'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Worker } = require('node:worker_threads');
const { classifyFile } = require('./storage.cjs');

const LIVE_WATCH_SKIP_RE = /\\(\$recycle\.bin|system volume information|node_modules|\.git|__pycache__|\.venv|\.cache|\.npm|temp|tmp|shadercache|gpucache|code cache|crashdumps|appdata\\local\\temp)\\/i;

class GlobalSearchEngine {
  constructor(userDataDir, options = {}) {
    this.userDataDir = userDataDir;
    this.cachePath = path.join(userDataDir, 'global-search-cache.tsv');
    this.getPriorityRoots = typeof options.getPriorityRoots === 'function' ? options.getPriorityRoots : () => [];
    this.getVaultFiles = typeof options.getVaultFiles === 'function' ? options.getVaultFiles : () => [];
    this.onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : null;

    // Active searchable in-memory index: 1024-entry string chunks + TypedArrays
    // Cuts V8 heap from ~155 MB (1.8M JS strings) down to ~45 MB AND speeds up search to ~1-3ms via C++ SIMD indexOf!
    this.CHUNK_SIZE = 1024;
    this.dirs = [];
    this.dirsLower = [];
    this.chunksOrig = [];
    this.chunksLower = [];
    this.dirIdx = new Int32Array(0);
    this.isDir = new Uint8Array(0);
    this.totalIndexed = 0;

    // Staging arrays while a background refresh is running (swapped cleanly on completion if cache already loaded)
    this._staging = null;
    this._hasLoadedIndex = false;
    this._hasDiskCache = false;
    this._cachedDiskCount = 0;
    this.lazyLoad = options.lazyLoad !== false;
    this._idleUnloadTimer = null;
    this._worker = null;
    this._vaultCache = null;
    this._vaultCacheAt = 0;
    this._statCache = new Map();
    // Separate live-watched entries map so real-time fs.watch events NEVER mutate worker-indexed dirs[]!
    this._liveEntries = new Map();
    this._liveWatchers = new Map();
    this._scanStartedAt = 0;
    this.status = {
      indexing: false,
      totalCount: 0,
      drives: [],
      lastUpdatedAt: 0,
      truncated: false,
      loaded: false,
    };

    if (this.lazyLoad) {
      this._readCacheHeaderSync();
    } else {
      this._loadCacheSync();
    }
    this._syncLiveWatchers();
  }

  _upsertLiveEntry(fullPath) {
    if (!fullPath) return;
    const resolved = path.resolve(fullPath);
    const low = resolved.toLowerCase();
    this._statCache.delete(low);

    let st;
    try {
      st = fs.statSync(resolved);
    } catch {
      // File/folder was deleted or renamed away; remove from liveEntries & mark missing in statCache
      this._liveEntries.delete(low);
      this._statCache.set(low, { missing: true, at: Date.now() });
      return;
    }

    const name = path.basename(resolved);
    if (!name || name.startsWith('~$')) return;
    const nameLow = name.toLowerCase();
    if (nameLow === 'desktop.ini' || nameLow === 'thumbs.db' || nameLow === '.ds_store') return;
    const isD = st.isDirectory();
    const now = Date.now();
    this._statCache.set(low, {
      isDirectory: isD,
      size: isD ? 0 : st.size,
      mtimeMs: st.mtimeMs,
      at: now,
      missing: false,
    });

    const dir = path.dirname(resolved);
    if (this._liveEntries.size > 3000) {
      const firstKey = this._liveEntries.keys().next().value;
      if (firstKey !== undefined) this._liveEntries.delete(firstKey);
    }
    this._liveEntries.set(low, {
      name,
      nameLow,
      dir,
      dirLow: dir.toLowerCase(),
      fullPath: resolved,
      isDirectory: isD,
      addedAt: now,
    });
  }

  _syncLiveWatchers() {
    if (process.platform !== 'win32') return;
    const desired = new Set();
    const home = os.homedir();
    for (const sub of ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music']) {
      const p = path.join(home, sub);
      try { if (fs.existsSync(p)) desired.add(path.resolve(p)); } catch {}
    }
    for (const r of (this.getPriorityRoots() || [])) {
      try { if (r && fs.existsSync(r)) desired.add(path.resolve(r)); } catch {}
    }
    for (const drv of (this.status.drives || [])) {
      if (drv && !drv.toUpperCase().startsWith('C:')) {
        try { if (fs.existsSync(drv)) desired.add(path.resolve(drv)); } catch {}
      }
    }

    for (const rootDir of desired) {
      const key = rootDir.toLowerCase();
      if (this._liveWatchers.has(key)) continue;
      try {
        const w = fs.watch(rootDir, { recursive: true, persistent: false }, (_eventType, relName) => {
          if (!relName) return;
          const relStr = String(relName);
          if (LIVE_WATCH_SKIP_RE.test('\\' + relStr + '\\')) return;
          const full = path.join(rootDir, relStr);
          this._upsertLiveEntry(full);
        });
        w.on('error', () => {
          try { w.close(); } catch {}
          this._liveWatchers.delete(key);
        });
        this._liveWatchers.set(key, w);
      } catch {}
    }
  }

  _emitStatus() {
    if (this.onStatusChange) {
      try { this.onStatusChange(this.getStatus()); } catch {}
    }
  }

  getStatus() {
    return {
      indexing: this.status.indexing,
      totalCount: this.totalIndexed || this._cachedDiskCount,
      stagingCount: this._staging ? this._staging.totalIndexed : (this.totalIndexed || this._cachedDiskCount),
      drives: this.status.drives.slice(),
      lastUpdatedAt: this.status.lastUpdatedAt,
      truncated: this.status.truncated,
      loaded: this._hasLoadedIndex,
      hasDiskCache: this._hasDiskCache,
    };
  }

  _readCacheHeaderSync() {
    let fd = -1;
    try {
      const st = fs.statSync(this.cachePath);
      if (!st.isFile() || st.size < 32) return false;
      fd = fs.openSync(this.cachePath, 'r');
      const headBuf = Buffer.allocUnsafe(512);
      const n = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
      if (n < 16) return false;
      let nl = headBuf.indexOf(10, 0);
      if (nl < 0 || nl > n) nl = n;
      const firstLine = headBuf.toString('utf8', 0, nl > 0 && headBuf[nl - 1] === 13 ? nl - 1 : nl);
      if (!firstLine.startsWith('#TUCKIN_IDX_V1\t')) return false;
      const header = firstLine.split('\t');
      const ts = Number(header[1]) || 0;
      const drives = (header[2] || '').split(',').filter(Boolean);
      this._hasDiskCache = true;
      this.status.drives = drives;
      this.status.lastUpdatedAt = ts;
      this.status.loaded = false;
      return true;
    } catch {
      return false;
    } finally {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  cancelIdleUnload() {
    if (this._idleUnloadTimer) {
      clearTimeout(this._idleUnloadTimer);
      this._idleUnloadTimer = null;
    }
  }

  scheduleIdleUnload(delayMs = 90000) {
    this.cancelIdleUnload();
    if (!this._hasLoadedIndex) return;
    this._idleUnloadTimer = setTimeout(() => {
      this._idleUnloadTimer = null;
      this.unloadIndexToSaveMemory();
    }, Math.max(5000, Number(delayMs) || 90000));
  }

  unloadIndexToSaveMemory() {
    this.cancelIdleUnload();
    if (this.status.indexing || !this._hasLoadedIndex) return false;
    // Never discard an index that hasn't been persisted to disk yet
    try {
      if (!fs.existsSync(this.cachePath)) return false;
    } catch {
      return false;
    }
    if (this.totalIndexed > 0) this._cachedDiskCount = this.totalIndexed;
    this.dirs = [];
    this.dirsLower = [];
    this.chunksOrig = [];
    this.chunksLower = [];
    this.dirIdx = new Int32Array(0);
    this.isDir = new Uint8Array(0);
    this._pendingChunkBuf = [];
    this._vaultCache = null;
    this._vaultCacheAt = 0;
    this._statCache.clear();
    this.totalIndexed = 0;
    this._hasLoadedIndex = false;
    this._hasDiskCache = true;
    this.status.loaded = false;
    this._emitStatus();
    return true;
  }

  ensureLoaded({ allowBackgroundRefresh = true } = {}) {
    this.cancelIdleUnload();
    if (this._hasLoadedIndex) return true;
    if (this.status.indexing) return true;
    const loaded = this._loadCacheSync();
    if (loaded) {
      this._syncLiveWatchers();
      this._emitStatus();
      const CACHE_FRESH_MS = 24 * 60 * 60 * 1000;
      if (allowBackgroundRefresh && (!this.status.lastUpdatedAt || (Date.now() - this.status.lastUpdatedAt) >= CACHE_FRESH_MS)) {
        setTimeout(() => {
          if (!this._worker && this._hasLoadedIndex) this.startBackgroundIndex(false);
        }, 300);
      }
      return true;
    }
    if (allowBackgroundRefresh) {
      this.startBackgroundIndex(false);
    }
    return false;
  }

  _loadCacheSync() {
    try {
      if (!fs.existsSync(this.cachePath)) return false;
      // Parse from raw Buffer line-by-line so V8 NEVER retains the entire 40MB TSV string via SlicedStrings!
      const buf = fs.readFileSync(this.cachePath);
      const len = buf.length;
      if (len < 16) return false;

      let nl = buf.indexOf(10, 0);
      if (nl < 0) nl = len;
      const firstLine = buf.toString('utf8', 0, nl > 0 && buf[nl - 1] === 13 ? nl - 1 : nl);
      if (!firstLine.startsWith('#TUCKIN_IDX_V1\t')) return false;
      const header = firstLine.split('\t');
      const ts = Number(header[1]) || 0;
      const drives = (header[2] || '').split(',').filter(Boolean);

      const dirs = [];
      const dirsLower = [];
      const chunksOrig = [];
      const chunksLower = [];
      let cap = 65536;
      let dirIdxBuf = new Int32Array(cap);
      let isDirBuf = new Uint8Array(cap);
      let count = 0;
      let chunkBuf = [];
      const CHUNK = this.CHUNK_SIZE;

      const growTyped = () => {
        const nextCap = cap * 2;
        const nextDirIdx = new Int32Array(nextCap);
        nextDirIdx.set(dirIdxBuf);
        const nextIsDir = new Uint8Array(nextCap);
        nextIsDir.set(isDirBuf);
        dirIdxBuf = nextDirIdx;
        isDirBuf = nextIsDir;
        cap = nextCap;
      };

      const flushChunk = () => {
        if (!chunkBuf.length) return;
        const orig = chunkBuf.join('\n');
        const low = orig.toLowerCase();
        chunksOrig.push(orig);
        chunksLower.push(low === orig ? orig : low);
        chunkBuf = [];
      };

      let pos = nl + 1;
      while (pos < len) {
        let end = buf.indexOf(10, pos);
        if (end < 0) end = len;
        let lineEnd = end;
        if (lineEnd > pos && buf[lineEnd - 1] === 13) lineEnd--;

        if (lineEnd - pos >= 3 && buf[pos + 1] === 9) {
          const c0 = buf[pos];
          if (c0 === 68) { // 'D\t'
            const d = buf.toString('utf8', pos + 2, lineEnd);
            const dl = d.toLowerCase();
            dirs.push(d);
            dirsLower.push(dl === d ? d : dl);
          } else if (c0 === 70) { // 'F\t<dIdx>\t<isD>\t<name>'
            const t1 = buf.indexOf(9, pos + 2);
            if (t1 > pos + 2 && t1 < lineEnd) {
              const t2 = buf.indexOf(9, t1 + 1);
              if (t2 > t1 + 1 && t2 < lineEnd) {
                let dIdx = 0;
                let valid = true;
                for (let k = pos + 2; k < t1; k++) {
                  const ch = buf[k] - 48;
                  if (ch < 0 || ch > 9) { valid = false; break; }
                  dIdx = dIdx * 10 + ch;
                }
                const isD = buf[t1 + 1] === 49 ? 1 : 0;
                if (valid && dIdx >= 0 && dIdx < dirs.length && t2 + 1 < lineEnd) {
                  const name = buf.toString('utf8', t2 + 1, lineEnd);
                  chunkBuf.push(name);
                  if (count >= cap) growTyped();
                  dirIdxBuf[count] = dIdx;
                  isDirBuf[count] = isD;
                  count++;
                  if (chunkBuf.length >= CHUNK) flushChunk();
                }
              }
            }
          }
        }
        pos = end + 1;
      }
      flushChunk();

      if (count > 0) {
        this.dirs = dirs;
        this.dirsLower = dirsLower;
        this.chunksOrig = chunksOrig;
        this.chunksLower = chunksLower;
        this.dirIdx = dirIdxBuf.slice(0, count);
        this.isDir = isDirBuf.slice(0, count);
        this.totalIndexed = count;
        this._cachedDiskCount = count;
        this._hasLoadedIndex = true;
        this._hasDiskCache = true;
        this.status.totalCount = this.totalIndexed;
        this.status.drives = drives;
        this.status.lastUpdatedAt = ts;
        this.status.loaded = true;
        return true;
      }
    } catch {}
    return false;
  }

  startBackgroundIndex(force = false) {
    // Skip redundant startup full-disk scan when disk cache is fresh (<24h); live fs.watch already captures real-time changes!
    const CACHE_FRESH_MS = 24 * 60 * 60 * 1000;
    if (
      !force &&
      this._hasLoadedIndex &&
      this.totalIndexed > 0 &&
      this.status.lastUpdatedAt > 0 &&
      (Date.now() - this.status.lastUpdatedAt) < CACHE_FRESH_MS
    ) {
      this._syncLiveWatchers();
      this._emitStatus();
      return;
    }

    if (this._worker) {
      if (!force) return;
      try {
        this._worker.postMessage({ type: 'cancel' });
        this._worker.terminate();
      } catch {}
      this._worker = null;
    }

    const useLiveAppend = !this._hasLoadedIndex;
    if (useLiveAppend) {
      this.dirs = [];
      this.dirsLower = [];
      this.chunksOrig = [];
      this.chunksLower = [];
      this.dirIdx = [];
      this.isDir = [];
      this.totalIndexed = 0;
      this._pendingChunkBuf = [];
      this._staging = null;
    } else {
      this._staging = {
        dirs: [],
        dirsLower: [],
        chunksOrig: [],
        chunksLower: [],
        dirIdx: [],
        isDir: [],
        totalIndexed: 0,
        pendingChunkBuf: [],
      };
    }

    this._scanStartedAt = Date.now();
    this.status.indexing = true;
    this.status.truncated = false;
    this._emitStatus();

    const rawWorkerPath = path.join(__dirname, 'search-worker.cjs');
    const unpackedWorkerPath = rawWorkerPath.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
    const workerPath = fs.existsSync(unpackedWorkerPath) ? unpackedWorkerPath : rawWorkerPath;
    const worker = new Worker(workerPath, {
      workerData: {
        priorityRoots: this.getPriorityRoots(),
        cachePath: this.cachePath,
        maxFiles: 2000000,
        maxDepth: 24,
      },
    });
    this._worker = worker;

    worker.on('message', msg => {
      if (this._worker !== worker || !msg) return;
      if (msg.type === 'batch') {
        if (Array.isArray(msg.drives) && msg.drives.length) {
          this.status.drives = msg.drives;
        }
        const target = this._staging || this;
        const pBuf = this._staging ? this._staging.pendingChunkBuf : (this._pendingChunkBuf || (this._pendingChunkBuf = []));
        const CHUNK = this.CHUNK_SIZE;
        const bDirs = msg.dirs || [];
        for (let i = 0; i < bDirs.length; i++) {
          const d = bDirs[i];
          const dl = d.toLowerCase();
          target.dirs.push(d);
          target.dirsLower.push(dl === d ? d : dl);
        }
        const bNames = msg.names || [];
        const bIdx = msg.dirIdx || [];
        const bIsD = msg.isDir || [];
        for (let i = 0; i < bNames.length; i++) {
          pBuf.push(bNames[i]);
          target.dirIdx.push(bIdx[i]);
          target.isDir.push(bIsD[i]);
          target.totalIndexed++;
          if (pBuf.length >= CHUNK) {
            const orig = pBuf.join('\n');
            const low = orig.toLowerCase();
            target.chunksOrig.push(orig);
            target.chunksLower.push(low === orig ? orig : low);
            pBuf.length = 0;
          }
        }
        if (!this._staging) {
          this.status.totalCount = this.totalIndexed;
        }
        this._emitStatus();
      } else if (msg.type === 'done') {
        const flushFinal = (target, pBuf) => {
          if (pBuf && pBuf.length) {
            const orig = pBuf.join('\n');
            const low = orig.toLowerCase();
            target.chunksOrig.push(orig);
            target.chunksLower.push(low === orig ? orig : low);
            pBuf.length = 0;
          }
        };
        if (this._staging) {
          flushFinal(this._staging, this._staging.pendingChunkBuf);
          this.dirs = this._staging.dirs;
          this.dirsLower = this._staging.dirsLower;
          this.chunksOrig = this._staging.chunksOrig;
          this.chunksLower = this._staging.chunksLower;
          this.dirIdx = Int32Array.from(this._staging.dirIdx);
          this.isDir = Uint8Array.from(this._staging.isDir);
          this.totalIndexed = this._staging.totalIndexed;
          this._staging = null;
        } else {
          flushFinal(this, this._pendingChunkBuf);
          this._pendingChunkBuf = [];
          if (Array.isArray(this.dirIdx)) this.dirIdx = Int32Array.from(this.dirIdx);
          if (Array.isArray(this.isDir)) this.isDir = Uint8Array.from(this.isDir);
        }
        // Keep only live entries touched after this scan started; older ones are already in the fresh index
        for (const [k, ent] of this._liveEntries.entries()) {
          if (ent.addedAt < this._scanStartedAt) this._liveEntries.delete(k);
        }
        this._statCache.clear();
        this._cachedDiskCount = this.totalIndexed;
        this._hasLoadedIndex = true;
        this._hasDiskCache = true;
        this.status.indexing = false;
        this.status.loaded = true;
        this.status.totalCount = this.totalIndexed;
        this.status.drives = Array.isArray(msg.drives) ? msg.drives : this.status.drives;
        this.status.lastUpdatedAt = Date.now();
        this.status.truncated = !!msg.truncated;
        this._worker = null;
        this._syncLiveWatchers();
        this._emitStatus();
      }
    });

    worker.on('error', () => {
      if (this._worker === worker) {
        this._worker = null;
        this._staging = null;
        this.status.indexing = false;
        this._emitStatus();
      }
    });

    worker.on('exit', () => {
      if (this._worker === worker) {
        this._worker = null;
        this.status.indexing = false;
        this._emitStatus();
      }
    });
  }

  search(rawQuery, opts = {}) {
    const t0 = Date.now();
    const query = String(rawQuery || '').trim();
    const limit = Math.max(10, Math.min(200, Number(opts.limit) || 100));
    const filter = String(opts.filter || 'all'); // 'all' | 'folder' | 'doc' | 'image' | 'video' | 'audio' | 'app'

    if (!query) {
      return {
        ok: true,
        query: '',
        items: [],
        totalMatched: 0,
        elapsedMs: 0,
        status: this.getStatus(),
      };
    }

    const rawTokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!rawTokens.length) {
      return { ok: true, query, items: [], totalMatched: 0, elapsedMs: 0, status: this.getStatus() };
    }

    // Lazy-hydrate index from disk (~0.27s for ~910k files) on first search after cold start or idle unload
    this.ensureLoaded({ allowBackgroundRefresh: true });

    // Separate path-qualified tokens (e.g. "d:", "docs\") from filename tokens
    const pathTokens = [];
    const nameTokens = [];
    for (const tok of rawTokens) {
      if (tok.includes('\\') || tok.includes('/') || /^[a-z]:$/.test(tok)) {
        pathTokens.push(tok.replace(/\//g, '\\'));
      } else {
        nameTokens.push(tok);
      }
    }

    // Index live Tuck In vault items (short 3s cache so rapid keystrokes stay ~2-4ms!)
    const nowMs = Date.now();
    if (!this._vaultCache || (nowMs - this._vaultCacheAt) > 3000) {
      this._vaultCache = this.getVaultFiles() || [];
      this._vaultCacheAt = nowMs;
    }
    const vaultFiles = this._vaultCache;
    const vaultMap = new Map();
    for (const vf of vaultFiles) {
      if (vf && vf.fullPath) {
        vaultMap.set(path.resolve(vf.fullPath).toLowerCase(), vf);
      }
    }

    const matchesCategoryFilter = (name, isD) => {
      if (filter === 'all') return true;
      if (filter === 'folder') return !!isD;
      if (isD) return false;
      const cls = classifyFile(name, false);
      if (filter === 'doc') return cls.category === 'document' || cls.category === 'code';
      if (filter === 'image') return cls.category === 'image';
      if (filter === 'video') return cls.category === 'video';
      if (filter === 'audio') return cls.category === 'audio';
      if (filter === 'app') return cls.category === 'app';
      return true;
    };

    const scoreCandidate = (nameLower, dirLower, isD, inVault) => {
      let score = 0;
      const tok0 = nameTokens[0] || '';
      if (tok0) {
        const dotIdx = nameLower.lastIndexOf('.');
        const stem = (!isD && dotIdx > 0) ? nameLower.slice(0, dotIdx) : nameLower;
        if (stem === tok0 || nameLower === tok0) score += 120;
        else if (nameLower.startsWith(tok0)) score += 65;
        else score += 25;
      } else {
        score += 20;
      }
      if (inVault) score += 45;
      // Prefer shallower, user-facing paths over deeply nested directories
      let slashes = 0;
      for (let i = 0; i < dirLower.length; i++) {
        if (dirLower.charCodeAt(i) === 92) slashes++;
      }
      score -= Math.min(24, slashes * 2.5);
      // Slight preference for non-system/non-hidden names
      if (nameLower.charCodeAt(0) === 46) score -= 12;
      return score;
    };

    const candidates = [];
    const seenPaths = new Set();
    const preSeenNames = new Set();
    let totalMatched = 0;
    const MAX_COLLECT = 600;

    // 1. Always check live Tuck In vault files first (guaranteed up-to-date even before background refresh finishes)
    for (let i = 0; i < vaultFiles.length; i++) {
      const vf = vaultFiles[i];
      if (!vf || !vf.fullPath || !vf.name) continue;
      const nl = vf.name.toLowerCase();
      const dir = path.dirname(vf.fullPath);
      const dl = dir.toLowerCase();
      let ok = true;
      for (let k = 0; k < nameTokens.length; k++) {
        if (nl.indexOf(nameTokens[k]) === -1) { ok = false; break; }
      }
      if (ok && pathTokens.length) {
        const fullLow = dl + '\\' + nl;
        for (let k = 0; k < pathTokens.length; k++) {
          if (fullLow.indexOf(pathTokens[k]) === -1) { ok = false; break; }
        }
      }
      if (!ok) continue;
      if (!matchesCategoryFilter(vf.name, vf.isDirectory)) continue;
      const key = path.resolve(vf.fullPath).toLowerCase();
      seenPaths.add(key);
      preSeenNames.add(nl);
      totalMatched++;
      candidates.push({
        name: vf.name,
        dir,
        fullPath: vf.fullPath,
        isDirectory: !!vf.isDirectory,
        score: scoreCandidate(nl, dl, !!vf.isDirectory, true),
        vaultItem: vf,
      });
    }

    // 1.5. Check real-time fs.watch live-created/modified entries (never shifts dirs[] indices!)
    if (this._liveEntries.size > 0) {
      for (const [key, le] of this._liveEntries.entries()) {
        if (seenPaths.has(key)) continue;
        let ok = true;
        for (let k = 0; k < nameTokens.length; k++) {
          if (le.nameLow.indexOf(nameTokens[k]) === -1) { ok = false; break; }
        }
        if (ok && pathTokens.length) {
          const fullLow = le.dirLow + '\\' + le.nameLow;
          for (let k = 0; k < pathTokens.length; k++) {
            if (fullLow.indexOf(pathTokens[k]) === -1) { ok = false; break; }
          }
        }
        if (!ok) continue;
        if (!matchesCategoryFilter(le.name, le.isDirectory)) continue;
        seenPaths.add(key);
        preSeenNames.add(le.nameLow);
        totalMatched++;
        if (candidates.length < MAX_COLLECT) {
          const vf = vaultMap.get(key) || null;
          candidates.push({
            name: le.name,
            dir: le.dir,
            fullPath: le.fullPath,
            isDirectory: le.isDirectory,
            score: scoreCandidate(le.nameLow, le.dirLow, le.isDirectory, !!vf),
            vaultItem: vf,
          });
        }
      }
    }

    // 2. Ultra-fast zero-split chunked full-disk scan (C++ SIMD indexOf without chunk split allocations!)
    const chunksOrig = this.chunksOrig;
    const chunksLow = this.chunksLower;
    const dIdxArr = this.dirIdx;
    const isDArr = this.isDir;
    const dirsArr = this.dirs;
    const dirsLowArr = this.dirsLower;
    const CHUNK = this.CHUNK_SIZE;
    const tok0 = nameTokens.length ? nameTokens[0] : '';
    const hasExtraNameToks = nameTokens.length > 1;
    const hasPathToks = pathTokens.length > 0;
    const hasPreSeen = preSeenNames.size > 0;
    const filterAll = filter === 'all';
    const filterFolder = filter === 'folder';

    const collectOrCountRow = (globalIdx, nl, getOrigName) => {
      const isD = isDArr[globalIdx] === 1;
      if (filterFolder) {
        if (!isD) return;
      } else if (!filterAll) {
        if (isD || !matchesCategoryFilter(nl, false)) return;
      }

      const dIdx = dIdxArr[globalIdx];
      const dl = dirsLowArr[dIdx];
      if (hasPathToks) {
        const fullLow = dl + '\\' + nl;
        for (let k = 0; k < pathTokens.length; k++) {
          if (fullLow.indexOf(pathTokens[k]) === -1) return;
        }
      }

      if (candidates.length < MAX_COLLECT) {
        const name = getOrigName();
        const dir = dirsArr[dIdx];
        const fullPath = dir.endsWith('\\') ? (dir + name) : (dir + '\\' + name);
        const key = fullPath.toLowerCase();
        if (seenPaths.has(key)) return;
        seenPaths.add(key);
        totalMatched++;
        const vf = vaultMap.get(key) || null;
        candidates.push({
          name,
          dir,
          fullPath,
          isDirectory: isD,
          score: scoreCandidate(nl, dl, isD, !!vf),
          vaultItem: vf,
        });
        return;
      }

      // Past MAX_COLLECT: zero orig/fullPath allocations unless filename collides with a matched vault/live entry
      if (hasPreSeen && preSeenNames.has(nl)) {
        const fullLow = dl.endsWith('\\') ? (dl + nl) : (dl + '\\' + nl);
        if (seenPaths.has(fullLow)) return;
      }
      totalMatched++;
    };

    for (let c = 0; c < chunksLow.length; c++) {
      const cLow = chunksLow[c];
      if (!cLow) continue;
      const cLen = cLow.length;
      let firstHit = 0;
      let extraPos = null;
      if (tok0) {
        firstHit = cLow.indexOf(tok0);
        if (firstHit === -1) continue;
        if (hasExtraNameToks) {
          extraPos = new Array(nameTokens.length);
          let allTokInChunk = true;
          for (let k = 1; k < nameTokens.length; k++) {
            const p = cLow.indexOf(nameTokens[k]);
            if (p === -1) { allTokInChunk = false; break; }
            extraPos[k] = p;
          }
          if (!allTokInChunk) continue;
        }
      }

      // Pure C++ SIMD count-only fast path for high-hit queries after MAX_COLLECT is already full
      if (tok0 && candidates.length >= MAX_COLLECT && !hasExtraNameToks && !hasPathToks && filterAll && !hasPreSeen) {
        let pos = firstHit;
        while (pos !== -1) {
          totalMatched++;
          const nlIdx = cLow.indexOf('\n', pos);
          if (nlIdx === -1) break;
          pos = cLow.indexOf(tok0, nlIdx + 1);
        }
        continue;
      }

      const baseIdx = c * CHUNK;
      const cOrig = chunksOrig[c];
      const sameCase = cOrig === cLow;
      let origLines = null;

      if (tok0) {
        let lineIdx = 0;
        let countPos = 0;
        let hit = firstHit;
        while (hit !== -1) {
          const lineStart = hit === 0 ? 0 : (cLow.lastIndexOf('\n', hit - 1) + 1);
          const nlAfter = cLow.indexOf('\n', hit);
          const lineEnd = nlAfter === -1 ? cLen : nlAfter;

          let extraOk = true;
          let jumpTo = -1;
          if (hasExtraNameToks) {
            for (let k = 1; k < nameTokens.length; k++) {
              let tp = extraPos[k];
              if (tp < lineStart) {
                tp = cLow.indexOf(nameTokens[k], lineStart);
                extraPos[k] = tp;
              }
              if (tp === -1) {
                // No more occurrences of this required token in the rest of the chunk
                extraOk = false;
                jumpTo = cLen;
                break;
              }
              if (tp >= lineEnd) {
                extraOk = false;
                // Leapfrog directly to the line containing the farthest missing token!
                const targetLineStart = tp === 0 ? 0 : (cLow.lastIndexOf('\n', tp - 1) + 1);
                if (targetLineStart > jumpTo) jumpTo = targetLineStart;
              }
            }
          }
          if (extraOk) {
            // Only count newlines up to lineStart for lines that actually pass all name tokens!
            if (lineStart > countPos) {
              let p = cLow.indexOf('\n', countPos);
              while (p !== -1 && p < lineStart) {
                lineIdx++;
                p = cLow.indexOf('\n', p + 1);
              }
              countPos = lineStart;
            }
            const nl = cLow.slice(lineStart, lineEnd);
            const idx = lineIdx;
            collectOrCountRow(baseIdx + idx, nl, () => {
              if (sameCase) return nl;
              if (!origLines) origLines = cOrig.split('\n');
              return origLines[idx];
            });
          }

          if (jumpTo >= cLen || lineEnd >= cLen) break;
          const nextFrom = jumpTo > lineEnd ? jumpTo : (lineEnd + 1);
          hit = cLow.indexOf(tok0, nextFrom);
        }
      } else {
        // Path-only or category-only query (no filename token): scan lines without splitting cLow
        let lineIdx = 0;
        let lineStart = 0;
        while (lineStart <= cLen) {
          const nlPos = cLow.indexOf('\n', lineStart);
          const lineEnd = nlPos === -1 ? cLen : nlPos;
          if (lineEnd > lineStart) {
            const nl = cLow.slice(lineStart, lineEnd);
            const idx = lineIdx;
            collectOrCountRow(baseIdx + idx, nl, () => {
              if (sameCase) return nl;
              if (!origLines) origLines = cOrig.split('\n');
              return origLines[idx];
            });
          }
          if (nlPos === -1) break;
          lineStart = nlPos + 1;
          lineIdx++;
        }
      }
    }

    // Also search any partial unflushed chunk during initial live scan
    if (this._pendingChunkBuf && this._pendingChunkBuf.length) {
      const baseIdx = chunksLow.length * CHUNK;
      for (let j = 0; j < this._pendingChunkBuf.length; j++) {
        const nm = this._pendingChunkBuf[j];
        const nl = nm.toLowerCase();
        if (tok0 && nl.indexOf(tok0) === -1) continue;
        let extraOk = true;
        if (hasExtraNameToks) {
          for (let k = 1; k < nameTokens.length; k++) {
            if (nl.indexOf(nameTokens[k]) === -1) { extraOk = false; break; }
          }
        }
        if (extraOk) collectOrCountRow(baseIdx + j, nl, () => nm);
      }
    }

    candidates.sort((a, b) => b.score - a.score || a.name.length - b.name.length || a.name.localeCompare(b.name));

    // 3. Hydrate live size/mtime ONLY for top displayed results (with 60s cache + 15ms budget so spinning HDDs never lag typing)
    const items = [];
    const statDeadline = Date.now() + 15;
    if (this._statCache.size > 6000) this._statCache.clear();
    for (let i = 0; i < candidates.length && items.length < limit; i++) {
      const c = candidates[i];
      let size = -1;
      let mtimeMs = 0;
      let isDirectory = c.isDirectory;
      if (c.vaultItem) {
        size = c.vaultItem.size || 0;
        mtimeMs = c.vaultItem.mtimeMs || 0;
        isDirectory = !!c.vaultItem.isDirectory;
      } else {
        const sKey = c.fullPath.toLowerCase();
        const cached = this._statCache.get(sKey);
        if (cached && (nowMs - cached.at) < 60000) {
          if (cached.missing) {
            totalMatched = Math.max(0, totalMatched - 1);
            continue;
          }
          isDirectory = cached.isDirectory;
          size = cached.size;
          mtimeMs = cached.mtimeMs;
        } else if (items.length < 25 || Date.now() <= statDeadline) {
          try {
            const st = fs.statSync(c.fullPath);
            isDirectory = st.isDirectory();
            size = isDirectory ? 0 : st.size;
            mtimeMs = st.mtimeMs;
            this._statCache.set(sKey, { isDirectory, size, mtimeMs, at: nowMs, missing: false });
          } catch {
            this._statCache.set(sKey, { missing: true, at: nowMs });
            totalMatched = Math.max(0, totalMatched - 1);
            continue;
          }
        }
      }
      const cls = classifyFile(c.name, isDirectory);
      items.push({
        name: c.name,
        dir: c.dir,
        fullPath: c.fullPath,
        isDirectory,
        category: cls.category,
        categoryLabel: cls.label,
        ext: cls.ext,
        size,
        mtimeMs,
        inVault: !!c.vaultItem,
        relPath: c.vaultItem?.relPath || null,
        tagId: c.vaultItem?.tagId || null,
      });
    }

    return {
      ok: true,
      query,
      items,
      totalMatched,
      elapsedMs: Date.now() - t0,
      status: this.getStatus(),
    };
  }

  dispose() {
    this.cancelIdleUnload();
    for (const w of this._liveWatchers.values()) {
      try { w.close(); } catch {}
    }
    this._liveWatchers.clear();
    if (this._worker) {
      try {
        this._worker.postMessage({ type: 'cancel' });
        this._worker.terminate();
      } catch {}
      this._worker = null;
    }
  }
}

module.exports = { GlobalSearchEngine };
