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

    // Active searchable in-memory index (flat parallel arrays for ~2-5ms full-disk scan in V8)
    this.dirs = [];
    this.dirsLower = [];
    this.names = [];
    this.namesLower = [];
    this.dirIdx = [];
    this.isDir = [];

    // Staging arrays while a background refresh is running (swapped cleanly on completion if cache already loaded)
    this._staging = null;
    this._hasLoadedIndex = false;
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
    };

    this._loadCacheSync();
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
    if (this._liveEntries.size > 20000) {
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
      totalCount: this.names.length,
      stagingCount: this._staging ? this._staging.names.length : this.names.length,
      drives: this.status.drives.slice(),
      lastUpdatedAt: this.status.lastUpdatedAt,
      truncated: this.status.truncated,
    };
  }

  _loadCacheSync() {
    try {
      if (!fs.existsSync(this.cachePath)) return false;
      const raw = fs.readFileSync(this.cachePath, 'utf8');
      if (!raw.startsWith('#TUCKIN_IDX_V1\t')) return false;
      const lines = raw.split('\n');
      const header = lines[0].split('\t');
      const ts = Number(header[1]) || 0;
      const drives = (header[2] || '').split(',').filter(Boolean);

      const dirs = [];
      const dirsLower = [];
      const names = [];
      const namesLower = [];
      const dirIdx = [];
      const isDir = [];

      for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        const c0 = line.charCodeAt(0);
        if (c0 === 68 && line.charCodeAt(1) === 9) { // 'D\t'
          const d = line.slice(2);
          dirs.push(d);
          dirsLower.push(d.toLowerCase());
        } else if (c0 === 70 && line.charCodeAt(1) === 9) { // 'F\t'
          const t1 = line.indexOf('\t', 2);
          if (t1 < 0) continue;
          const t2 = line.indexOf('\t', t1 + 1);
          if (t2 < 0) continue;
          const dIdx = parseInt(line.slice(2, t1), 10);
          const isD = line.charCodeAt(t1 + 1) === 49 ? 1 : 0;
          const name = line.slice(t2 + 1);
          if (!Number.isFinite(dIdx) || dIdx < 0 || dIdx >= dirs.length || !name) continue;
          names.push(name);
          namesLower.push(name.toLowerCase());
          dirIdx.push(dIdx);
          isDir.push(isD);
        }
      }

      if (names.length > 0) {
        this.dirs = dirs;
        this.dirsLower = dirsLower;
        this.names = names;
        this.namesLower = namesLower;
        this.dirIdx = dirIdx;
        this.isDir = isDir;
        this._hasLoadedIndex = true;
        this.status.totalCount = names.length;
        this.status.drives = drives;
        this.status.lastUpdatedAt = ts;
        return true;
      }
    } catch {}
    return false;
  }

  startBackgroundIndex(force = false) {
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
      this.names = [];
      this.namesLower = [];
      this.dirIdx = [];
      this.isDir = [];
      this._staging = null;
    } else {
      this._staging = {
        dirs: [],
        dirsLower: [],
        names: [],
        namesLower: [],
        dirIdx: [],
        isDir: [],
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
        const bDirs = msg.dirs || [];
        for (let i = 0; i < bDirs.length; i++) {
          target.dirs.push(bDirs[i]);
          target.dirsLower.push(bDirs[i].toLowerCase());
        }
        const bNames = msg.names || [];
        const bIdx = msg.dirIdx || [];
        const bIsD = msg.isDir || [];
        for (let i = 0; i < bNames.length; i++) {
          target.names.push(bNames[i]);
          target.namesLower.push(bNames[i].toLowerCase());
          target.dirIdx.push(bIdx[i]);
          target.isDir.push(bIsD[i]);
        }
        if (!this._staging) {
          this.status.totalCount = this.names.length;
        }
        this._emitStatus();
      } else if (msg.type === 'done') {
        if (this._staging) {
          this.dirs = this._staging.dirs;
          this.dirsLower = this._staging.dirsLower;
          this.names = this._staging.names;
          this.namesLower = this._staging.namesLower;
          this.dirIdx = this._staging.dirIdx;
          this.isDir = this._staging.isDir;
          this._staging = null;
        }
        // Keep only live entries touched after this scan started; older ones are already in the fresh index
        for (const [k, ent] of this._liveEntries.entries()) {
          if (ent.addedAt < this._scanStartedAt) this._liveEntries.delete(k);
        }
        this._statCache.clear();
        this._hasLoadedIndex = true;
        this.status.indexing = false;
        this.status.totalCount = this.names.length;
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

    // 2. Tight in-memory full-disk scan (~2-6ms for 300k+ files)
    const nArr = this.names;
    const nlArr = this.namesLower;
    const dIdxArr = this.dirIdx;
    const isDArr = this.isDir;
    const dirsArr = this.dirs;
    const dirsLowArr = this.dirsLower;
    const len = nlArr.length;
    const tok0 = nameTokens.length ? nameTokens[0] : '';
    const hasExtraNameToks = nameTokens.length > 1;
    const hasPathToks = pathTokens.length > 0;

    for (let i = 0; i < len; i++) {
      const nl = nlArr[i];
      if (tok0 && nl.indexOf(tok0) === -1) continue;
      if (hasExtraNameToks) {
        let ok = true;
        for (let k = 1; k < nameTokens.length; k++) {
          if (nl.indexOf(nameTokens[k]) === -1) { ok = false; break; }
        }
        if (!ok) continue;
      }
      const dIdx = dIdxArr[i];
      const dl = dirsLowArr[dIdx];
      if (hasPathToks) {
        const fullLow = dl + '\\' + nl;
        let ok = true;
        for (let k = 0; k < pathTokens.length; k++) {
          if (fullLow.indexOf(pathTokens[k]) === -1) { ok = false; break; }
        }
        if (!ok) continue;
      }
      const isD = isDArr[i] === 1;
      const name = nArr[i];
      if (!matchesCategoryFilter(name, isD)) continue;

      const dir = dirsArr[dIdx];
      const fullPath = dir.endsWith('\\') ? (dir + name) : (dir + '\\' + name);
      const key = fullPath.toLowerCase();
      if (seenPaths.has(key)) continue;

      totalMatched++;
      if (candidates.length < MAX_COLLECT) {
        seenPaths.add(key);
        const vf = vaultMap.get(key) || null;
        candidates.push({
          name,
          dir,
          fullPath,
          isDirectory: isD,
          score: scoreCandidate(nl, dl, isD, !!vf),
          vaultItem: vf,
        });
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
