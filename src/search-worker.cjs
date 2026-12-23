'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const SKIP_DIRS_ANYWHERE = new Set([
  '$recycle.bin', 'system volume information', 'node_modules', '.git', '.svn', '.hg',
  '__pycache__', '.venv', 'venv', 'site-packages', '.cache', '.npm', '.yarn', '.pnpm-store',
  '.gradle', '.cargo', '.rustup', 'msocache', 'recovery', 'perflogs', 'config.msi',
  'found.000', '$windows.~bt', '$windows.~ws', 'windowsapps', 'wpsystem', 'wudownloadcache',
  'shadercache', 'dxcache', 'gpucache', 'code cache', 'service worker', 'indexeddb',
  'crashdumps', 'temp', 'tmp', 'bower_components', '.mypy_cache', '.pytest_cache',
  'cache2', 'code_cache', 'dawncache', 'grshadercache',
]);

const SKIP_ROOT_DIRS_C = new Set([
  'windows', 'programdata', 'program files', 'program files (x86)', 'intel', 'amd', 'nvidia',
  'drivers', 'perflogs', 'recovery', 'msocache', 'boot', 'inetpub', 'swsetup', 'esupport',
]);

function getFixedDrives() {
  if (process.platform !== 'win32') return ['/'];
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      "[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { $_.RootDirectory.FullName }"
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const list = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (list.length) return list;
  } catch {}
  const fallback = [];
  for (const code of ['C', 'D', 'E', 'F', 'G', 'H']) {
    const p = `${code}:\\`;
    try { if (fs.existsSync(p)) fallback.push(p); } catch {}
  }
  return fallback.length ? fallback : ['C:\\'];
}

function runScan() {
  const {
    priorityRoots = [],
    cachePath = '',
    maxFiles = 2000000,
    maxDepth = 24,
  } = workerData || {};

  const drives = getFixedDrives();
  const home = os.homedir();
  const queue = [];
  const seenDirs = new Set();

  const enqueue = (dirPath, depth = 0) => {
    if (!dirPath || typeof dirPath !== 'string') return;
    let resolved;
    try { resolved = path.resolve(dirPath); } catch { return; }
    const norm = resolved.toLowerCase();
    if (seenDirs.has(norm)) return;
    try {
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return;
    } catch { return; }
    seenDirs.add(norm);
    queue.push({ dir: resolved, depth });
  };

  // 1. Highest priority: Tuck In vault & user mapped folders
  for (const r of priorityRoots) enqueue(r, 0);

  // 2. Common user folders & Start Menu shortcuts (so apps are instantly searchable)
  for (const sub of ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music']) {
    enqueue(path.join(home, sub), 0);
  }
  if (process.platform === 'win32') {
    const pubDesk = path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop');
    enqueue(pubDesk, 0);
    if (process.env.ProgramData) {
      enqueue(path.join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), 0);
    }
    if (process.env.APPDATA) {
      enqueue(path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), 0);
      enqueue(path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Recent'), 0);
    }
  }

  // 3. All fixed local drives (non-C roots + non-system C top-level dirs + other user home dirs)
  for (const drv of drives) {
    if (drv.toUpperCase().startsWith('C:')) {
      try {
        for (const d of fs.readdirSync(drv, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const low = d.name.toLowerCase();
          if (SKIP_ROOT_DIRS_C.has(low) || SKIP_DIRS_ANYWHERE.has(low) || low === 'users') continue;
          enqueue(path.join(drv, d.name), 1);
        }
      } catch {}
      try {
        for (const d of fs.readdirSync(home, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const low = d.name.toLowerCase();
          if (low === 'appdata' || low.startsWith('.') || SKIP_DIRS_ANYWHERE.has(low)) continue;
          enqueue(path.join(home, d.name), 1);
        }
      } catch {}
    } else {
      enqueue(drv, 0);
    }
  }

  const dirs = [];
  const names = [];
  const dirIdx = [];
  const isDirFlags = [];

  let batchDirs = [];
  let batchNames = [];
  let batchDirIdx = [];
  let batchIsDir = [];
  let lastFlush = Date.now();
  let qHead = 0;

  const flushBatch = () => {
    if (!batchDirs.length && !batchNames.length) return;
    parentPort.postMessage({
      type: 'batch',
      drives,
      dirs: batchDirs,
      names: batchNames,
      dirIdx: batchDirIdx,
      isDir: batchIsDir,
      totalCount: names.length,
    });
    batchDirs = [];
    batchNames = [];
    batchDirIdx = [];
    batchIsDir = [];
    lastFlush = Date.now();
  };

  let cancelled = false;
  parentPort.on('message', msg => {
    if (msg && msg.type === 'cancel') cancelled = true;
  });

  let dirsSinceYield = 0;

  const step = () => {
    if (cancelled) {
      parentPort.postMessage({ type: 'cancelled' });
      return;
    }

    const sliceStart = Date.now();
    while (qHead < queue.length && names.length < maxFiles) {
      const { dir, depth } = queue[qHead++];
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      const globalDirIdx = dirs.length;
      dirs.push(dir);
      batchDirs.push(dir);

      for (let i = 0; i < entries.length; i++) {
        const ent = entries[i];
        const name = ent.name;
        const low = name.toLowerCase();
        const isD = ent.isDirectory();
        if (low === 'desktop.ini' || low === 'thumbs.db' || low === '.ds_store') continue;
        if (name.startsWith('~$')) continue;
        if (isD && (SKIP_DIRS_ANYWHERE.has(low) || low === 'appdata')) continue;

        names.push(name);
        dirIdx.push(globalDirIdx);
        isDirFlags.push(isD ? 1 : 0);

        batchNames.push(name);
        batchDirIdx.push(globalDirIdx);
        batchIsDir.push(isD ? 1 : 0);

        if (isD && depth < maxDepth && !ent.isSymbolicLink()) {
          const childPath = path.join(dir, name);
          const norm = childPath.toLowerCase();
          if (!seenDirs.has(norm)) {
            seenDirs.add(norm);
            queue.push({ dir: childPath, depth: depth + 1 });
          }
        }
        if (names.length >= maxFiles) break;
      }

      dirsSinceYield++;
      if (Date.now() - lastFlush >= 450) {
        flushBatch();
      }
      // Keep CPU & disk gentle by yielding briefly every ~45ms
      if (dirsSinceYield >= 120 && (Date.now() - sliceStart) >= 45) {
        dirsSinceYield = 0;
        setTimeout(step, 2);
        return;
      }
    }

    flushBatch();

    // Persist compact TSV cache for <150ms instant reload on next startup
    if (cachePath && !cancelled) {
      try {
        fs.mkdirSync(path.dirname(cachePath), { recursive: true });
        const tmp = cachePath + '.tmp';
        const lines = [];
        lines.push(`#TUCKIN_IDX_V1\t${Date.now()}\t${drives.join(',')}`);
        for (let i = 0; i < dirs.length; i++) {
          lines.push(`D\t${dirs[i]}`);
        }
        for (let i = 0; i < names.length; i++) {
          lines.push(`F\t${dirIdx[i]}\t${isDirFlags[i]}\t${names[i]}`);
        }
        fs.writeFileSync(tmp, lines.join('\n'), 'utf8');
        fs.renameSync(tmp, cachePath);
      } catch {}
    }

    parentPort.postMessage({
      type: 'done',
      drives,
      totalCount: names.length,
      dirCount: dirs.length,
      truncated: names.length >= maxFiles,
    });
  };

  step();
}

runScan();
