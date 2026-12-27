'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const DESKTOP_HIDDEN_VAULT_NAME = '.TuckIn收纳箱';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.ico', '.tif', '.tiff', '.avif', '.heic']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.flv', '.wmv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.aac', '.ogg', '.m4a', '.wma']);
const DOC_EXTS = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.rtf', '.csv', '.pages', '.numbers', '.key', '.epub']);
const ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.dmg', '.iso']);
const CODE_EXTS = new Set(['.js', '.ts', '.cjs', '.mjs', '.json', '.html', '.css', '.py', '.jsx', '.tsx', '.vue', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.sh', '.bat', '.ps1', '.yml', '.yaml', '.xml', '.sql']);
const DESIGN_EXTS = new Set(['.psd', '.psb', '.ai', '.aep', '.prproj', '.fig', '.sketch', '.xd', '.blend', '.c4d', '.glb', '.gltf', '.obj', '.fbx']);

const SHORTCUT_EXTS = new Set(['.lnk', '.url', '.webloc', '.desktop', '.appref-ms']);
const APP_EXTS = new Set(['.lnk', '.url', '.webloc', '.desktop', '.appref-ms', '.exe', '.app']);
const TEMP_DOWNLOAD_EXTS = new Set(['.crdownload', '.part', '.tmp', '.download', '.opdownload', '.filepart', '.!qb', '.partial']);

const DEFAULT_TAG_EXTENSIONS = {
  tag_orange: [...DESIGN_EXTS, '.js', '.ts', '.json', '.html', '.css', '.py'],
  tag_red: [],
  tag_yellow: [...DOC_EXTS],
  tag_green: [...IMAGE_EXTS],
  tag_blue: [...VIDEO_EXTS],
  tag_cyan: [...AUDIO_EXTS],
  tag_indigo: [...APP_EXTS],
  tag_purple: [...ARCHIVE_EXTS],
};

const SYSTEM_DESKTOP_ICONS = {
  __sys_thispc__: {
    key: '__sys_thispc__',
    name: '此电脑',
    fileName: '此电脑.lnk',
    guid: '{20D04FE0-3AEA-1069-A2D8-08002B30309D}',
    args: 'shell:MyComputerFolder',
  },
  __sys_recyclebin__: {
    key: '__sys_recyclebin__',
    name: '回收站',
    fileName: '回收站.lnk',
    guid: '{645FF040-5081-101B-9F08-00AA002F954E}',
    args: 'shell:RecycleBinFolder',
  },
};

const DEFAULT_COLOR_TAGS = [
  { id: 'tag_indigo', name: '应用',     color: '#6366f1', order: [], extensions: [...DEFAULT_TAG_EXTENSIONS.tag_indigo] },
  { id: 'tag_yellow', name: '文档资料', color: '#facc15', order: [], extensions: [...DEFAULT_TAG_EXTENSIONS.tag_yellow] },
  { id: 'tag_blue',   name: '视频素材', color: '#0ea5e9', order: [], extensions: [...DEFAULT_TAG_EXTENSIONS.tag_blue] },
  { id: 'tag_cyan',   name: '音频素材', color: '#14b8a6', order: [], extensions: [...DEFAULT_TAG_EXTENSIONS.tag_cyan] },
  { id: 'tag_green',  name: '图片素材', color: '#22c55e', order: [], extensions: [...DEFAULT_TAG_EXTENSIONS.tag_green] },
  { id: 'tag_orange', name: '重要工作', color: '#f97316', order: [], extensions: [...DEFAULT_TAG_EXTENSIONS.tag_orange] },
  { id: 'tag_red',    name: '待处理',   color: '#ef4444', order: [], extensions: [...DEFAULT_TAG_EXTENSIONS.tag_red] },
  { id: 'tag_purple', name: '归档备份', color: '#a855f7', order: [], extensions: [...DEFAULT_TAG_EXTENSIONS.tag_purple] },
];

const DEFAULT_TAG_IDS = new Set(DEFAULT_COLOR_TAGS.map(t => t.id));

const IGNORED_NAMES = new Set([
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  '.localized',
  '.deskdock-meta.json',
]);

function parseExtensions(input) {
  const list = Array.isArray(input)
    ? input
    : String(input || '').split(/[\s,，;；|/]+/);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    let s = String(raw || '').trim().toLowerCase();
    if (!s) continue;
    s = s.replace(/^\*+/, '');
    if (!s.startsWith('.')) s = '.' + s;
    if (!/^\.[a-z0-9_+-]{1,24}$/.test(s)) continue;
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function sanitizeFolderName(name) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.+$/g, '')
    .trim();
  return cleaned || '未命名标签';
}

function classifyFile(fileName, isDirectory) {
  const ext = path.extname(fileName).toLowerCase();
  if (APP_EXTS.has(ext)) return { category: 'app', label: '应用', ext: 'APP' };
  if (isDirectory) return { category: 'folder', label: '文件夹', ext: 'DIR' };
  const extBadge = ext ? ext.slice(1).toUpperCase().slice(0, 6) : 'FILE';
  if (IMAGE_EXTS.has(ext)) return { category: 'image', label: '图片', ext: extBadge };
  if (VIDEO_EXTS.has(ext)) return { category: 'video', label: '视频', ext: extBadge };
  if (AUDIO_EXTS.has(ext)) return { category: 'audio', label: '音频', ext: extBadge };
  if (DOC_EXTS.has(ext)) return { category: 'document', label: '文档', ext: extBadge };
  if (ARCHIVE_EXTS.has(ext)) return { category: 'archive', label: '压缩包', ext: extBadge };
  if (DESIGN_EXTS.has(ext)) return { category: 'design', label: '设计工程', ext: extBadge };
  if (CODE_EXTS.has(ext)) return { category: 'code', label: '代码', ext: extBadge };
  return { category: 'other', label: '其他', ext: extBadge };
}

function normalizeDirKey(dirPath) {
  const resolved = path.resolve(dirPath || '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSamePath(a, b) {
  return normalizeDirKey(a) === normalizeDirKey(b);
}

function isSubPath(parentDir, candidate) {
  const p = normalizeDirKey(parentDir);
  const c = normalizeDirKey(candidate);
  if (p === c) return false;
  const rel = path.relative(p, c);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function getUniquePath(destDir, baseName) {
  let target = path.join(destDir, baseName);
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  for (let i = 1; i < 9999; i++) {
    const candidate = path.join(destDir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(destDir, `${stem}_${Date.now()}${ext}`);
}

function copyRecursiveSync(src, dest) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    const linkTarget = fs.readlinkSync(src);
    fs.symlinkSync(linkTarget, dest);
    return;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursiveSync(path.join(src, entry), path.join(dest, entry));
    }
    return;
  }
  fs.copyFileSync(src, dest);
}

function safeMoveSync(src, dest) {
  if (isSamePath(src, dest)) return dest;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
    return dest;
  } catch (err) {
    // Only fall back to copy+remove for cross-device moves (EXDEV).
    // Never copy on EBUSY/EPERM (e.g., WPS/Office still holding the file open),
    // otherwise retries would create duplicate copies in the vault!
    if (err && err.code === 'EXDEV') {
      const srcStat = fs.lstatSync(src);
      copyRecursiveSync(src, dest);
      // Verify copied target exists (and matches size for regular files) before removing source
      const dstStat = fs.lstatSync(dest);
      if (srcStat.isFile() && dstStat.size !== srcStat.size) {
        try { fs.rmSync(dest, { recursive: true, force: true }); } catch {}
        throw new Error('跨盘复制校验未通过，已保留原文件');
      }
      try {
        fs.rmSync(src, { recursive: true, force: true });
      } catch (rmErr) {
        // Source is still locked -> roll back the copied target so zero duplicates are left behind
        try { fs.rmSync(dest, { recursive: true, force: true }); } catch {}
        throw rmErr;
      }
      return dest;
    }
    throw err;
  }
}

function safeCopySync(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  copyRecursiveSync(src, dest);
  return dest;
}

class DeskTagStorage {
  constructor(userDataDir, desktopDir) {
    this.userDataDir = userDataDir;
    this.desktopDir = desktopDir || path.join(os.homedir(), 'Desktop');
    this.storePath = path.join(userDataDir, 'desktag-store.json');
    this.data = this._load();
    this._migrateIfNeeded();
    this.ensureStorageDir();
  }

  _migrateIfNeeded() {
    const curVer = Number(this.data.version) || 1;
    let migrated = false;

    if (curVer < 2) {
      // v1 -> v2: Split combined '视频音频' (tag_blue) into '视频素材' (tag_blue) + '音频素材' (tag_cyan)
      const blueIdx = this.data.tags.findIndex(t => t.id === 'tag_blue');
      const hasCyan = this.data.tags.some(t => t.id === 'tag_cyan');

      const root = this.data.settings.storageDir;
      const vault = this._getVault();
      const oldSubDir = path.join(root, '视频音频');
      const videoSubDir = path.join(root, '视频素材');
      const audioSubDir = path.join(root, '音频素材');

      if (blueIdx >= 0 && this.data.tags[blueIdx].name === '视频音频') {
        this.data.tags[blueIdx].name = '视频素材';
      }
      if (!hasCyan) {
        const cyanTag = { id: 'tag_cyan', name: '音频素材', color: '#14b8a6', order: [] };
        if (blueIdx >= 0) this.data.tags.splice(blueIdx + 1, 0, cyanTag);
        else this.data.tags.push(cyanTag);
      }

      if (this.data.settings.organizeBySubfolders && fs.existsSync(oldSubDir)) {
        try {
          fs.mkdirSync(videoSubDir, { recursive: true });
          fs.mkdirSync(audioSubDir, { recursive: true });
          for (const entry of fs.readdirSync(oldSubDir)) {
            if (this._shouldIgnoreEntry(entry)) continue;
            const srcFull = path.join(oldSubDir, entry);
            let isDir = false;
            try { isDir = fs.statSync(srcFull).isDirectory(); } catch {}
            const cls = classifyFile(entry, isDir);
            const isAudio = cls.category === 'audio';
            const destDir = isAudio ? audioSubDir : videoSubDir;
            const destFull = getUniquePath(destDir, entry);
            const oldRel = this._relKey(srcFull);
            safeMoveSync(srcFull, destFull);
            const newRel = this._relKey(destFull);
            const prevMeta = vault.files[oldRel] || {};
            delete vault.files[oldRel];
            vault.files[newRel] = { ...prevMeta, tagId: isAudio ? 'tag_cyan' : 'tag_blue' };
          }
          if (fs.readdirSync(oldSubDir).length === 0) {
            fs.rmdirSync(oldSubDir);
          }
        } catch (err) {
          console.error('[DeskTagStorage] v2 migration folder split failed:', err);
        }
      } else {
        for (const [relKey, meta] of Object.entries(vault.files)) {
          if (meta && meta.tagId === 'tag_blue') {
            const cls = classifyFile(path.basename(relKey), false);
            if (cls.category === 'audio') meta.tagId = 'tag_cyan';
          }
        }
      }
      this.data.version = 2;
      migrated = true;
    }

    if ((Number(this.data.version) || 1) < 3) {
      // v2 -> v3: Add dedicated '应用' tag for desktop shortcuts & apps, and allow organizing shortcuts by default
      const hasAppTag = this.data.tags.some(t => t.id === 'tag_indigo');
      if (!hasAppTag) {
        const appTag = { id: 'tag_indigo', name: '应用', color: '#6366f1', order: [], extensions: [...DEFAULT_TAG_EXTENSIONS.tag_indigo] };
        const purpleIdx = this.data.tags.findIndex(t => t.id === 'tag_purple');
        if (purpleIdx >= 0) this.data.tags.splice(purpleIdx, 0, appTag);
        else this.data.tags.push(appTag);
      }
      this.data.settings.skipDesktopShortcuts = false;
      this.data.version = 3;
      migrated = true;
    }

    if ((Number(this.data.version) || 1) < 4) {
      // v3 -> v4: Populate default tags with their actual built-in suffixes so editing shows them clearly
      for (const t of this.data.tags) {
        if (DEFAULT_TAG_IDS.has(t.id)) {
          const cur = parseExtensions(t.extensions || []);
          const def = DEFAULT_TAG_EXTENSIONS[t.id] || [];
          t.extensions = parseExtensions([...def, ...cur]);
        }
      }
      this.data.version = 4;
      migrated = true;
    }

    if ((Number(this.data.version) || 1) < 5) {
      // v4 -> v5: Default tag order: 应用 -> 文档资料 -> 视频素材 -> 音频素材 -> 图片素材 -> 重要工作 -> 待处理 -> 归档备份 -> custom tags
      const prefOrder = ['tag_indigo', 'tag_yellow', 'tag_blue', 'tag_cyan', 'tag_green', 'tag_orange', 'tag_red', 'tag_purple'];
      const byId = new Map(this.data.tags.map(t => [t.id, t]));
      const next = [];
      const seen = new Set();
      for (const id of prefOrder) {
        if (byId.has(id)) {
          next.push(byId.get(id));
          seen.add(id);
        }
      }
      for (const t of this.data.tags) {
        if (!seen.has(t.id)) next.push(t);
      }
      this.data.tags = next;
      this.data.version = 5;
      migrated = true;
    }

    if (curVer < 6) {
      // v5 -> v6: Snappier default auto-hide delay (420ms -> 160ms) if user hasn't customized it
      if (this.data.settings.autoHideDelayMs === 420) {
        this.data.settings.autoHideDelayMs = 160;
      }
      this.data.version = 6;
      migrated = true;
    }

    // If storageDir was set directly to Desktop, store inside Desktop's hidden vault so files never clutter the Desktop
    if (this.data.settings.storageDir && isSamePath(this.data.settings.storageDir, this.desktopDir)) {
      this.data.settings.storageDir = this.getDesktopHiddenVaultDir();
      migrated = true;
    }

    if (migrated) this.save();
  }

  getDesktopHiddenVaultDir() {
    return path.join(this.desktopDir, DESKTOP_HIDDEN_VAULT_NAME);
  }

  isDesktopHiddenVault(dirPath) {
    if (!dirPath) return false;
    return isSamePath(dirPath, this.getDesktopHiddenVaultDir());
  }

  resolveEffectiveStorageDir(rawDir) {
    const cleaned = String(rawDir || '').trim();
    if (!cleaned) return this.data.settings.storageDir;
    const resolved = path.resolve(cleaned);
    if (isSamePath(resolved, this.desktopDir)) {
      return this.getDesktopHiddenVaultDir();
    }
    return resolved;
  }

  hideDesktopVaultOnWindows(dirPath) {
    if (process.platform !== 'win32') return;
    if (!dirPath || !this.isDesktopHiddenVault(dirPath)) return;
    try {
      if (fs.existsSync(dirPath)) {
        // Hide the single container folder from Windows Desktop (+H +S) while keeping all user files inside 100% normal
        execFileSync('attrib.exe', ['+H', '+S', dirPath], {
          windowsHide: true,
          stdio: 'ignore',
        });
      }
    } catch {}
  }

  _defaultSettings() {
    const defaultVault = path.join(os.homedir(), 'Documents', 'DeskTag收纳箱');
    return {
      storageDir: defaultVault,
      language: 'auto', // 'auto' | 'zh-CN' | 'zh-TW' | 'en' | 'ja' | 'ko' | 'de' | 'es'
      dropAction: 'move', // 'move' | 'copy'
      organizeBySubfolders: true,
      dockEdge: 'left', // 'left' | 'right' | 'top'
      edgeAutoPopup: true,
      edgeTriggerScope: 'block-fullscreen', // 'block-fullscreen' | 'block-maximized' | 'desktop-only'
      triggerZoneMode: 'center', // 'hint' | 'center' | 'full'
      edgeTriggerWidth: 4,
      edgeTriggerDelayMs: 80,
      autoHideDelayMs: 160,
      showEdgeHint: true,
      edgeHintOffsetRatio: 0.5,
      monitorMode: 'primary', // 'primary' | 'active'
      openAtLogin: false,
      enableShortcut: true,
      globalShortcut: 'Alt+Space',
      skipDesktopShortcuts: false,
      autoWatchDesktop: false,
      enableCalendar: true,
      pinned: false,
      viewMode: 'small', // default fallback: 'large' | 'small' | 'list'
      viewModes: {}, // per-tag / per-view display mode map: { [viewId]: 'large' | 'small' | 'list' }
      bubbleWidth: 0, // 0 = auto; custom px for left/right dock
      topBubbleWidth: 0, // 0 = auto (aligned full-width with top bar)
      topBubbleHeight: 0, // 0 = auto (generous height under top bar)
    };
  }

  _load() {
    const defaults = {
      version: 6,
      settings: this._defaultSettings(),
      tags: DEFAULT_COLOR_TAGS.map(t => ({ ...t, order: [], extensions: [...(t.extensions || [])] })),
      vaults: {},
      linkedFolders: [],
      calendarTodos: {},
    };
    const candidates = [this.storePath, this.storePath + '.bak'];
    for (const filePath of candidates) {
      try {
        if (!fs.existsSync(filePath)) continue;
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (raw && typeof raw === 'object') {
          const settings = { ...defaults.settings, ...(raw.settings || {}) };
          const tags = Array.isArray(raw.tags) && raw.tags.length
            ? raw.tags.map(t => ({
                id: String(t.id || ''),
                name: String(t.name || '未命名'),
                color: String(t.color || '#9a9a9a'),
                order: Array.isArray(t.order) ? t.order.map(String) : [],
                extensions: parseExtensions(t.extensions || []),
              })).filter(t => t.id)
            : defaults.tags.map(t => ({ ...t, extensions: [] }));
          const vaults = (raw.vaults && typeof raw.vaults === 'object') ? raw.vaults : {};
          const linkedFolders = Array.isArray(raw.linkedFolders)
            ? raw.linkedFolders.map(lf => ({
                id: String(lf?.id || ''),
                name: String(lf?.name || '').trim() || path.basename(String(lf?.dirPath || '')) || '本地文件夹',
                dirPath: path.resolve(String(lf?.dirPath || '')),
                addedAt: Number(lf?.addedAt) || Date.now(),
              })).filter(lf => lf.id && lf.dirPath)
            : [];
          const calendarTodos = (raw.calendarTodos && typeof raw.calendarTodos === 'object' && !Array.isArray(raw.calendarTodos))
            ? raw.calendarTodos
            : {};
          return { version: Number(raw.version) || 1, settings, tags, vaults, linkedFolders, calendarTodos };
        }
      } catch {
        // Try backup file if primary JSON was corrupted
      }
    }
    return defaults;
  }

  save() {
    try {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      const tmp = this.storePath + '.tmp';
      const bak = this.storePath + '.bak';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      if (fs.existsSync(this.storePath)) {
        try { fs.copyFileSync(this.storePath, bak); } catch {}
      }
      fs.renameSync(tmp, this.storePath);
    } catch (err) {
      console.error('[DeskTagStorage] save failed:', err);
    }
  }

  getStorageDirItemCount(dirPath = null) {
    const dir = dirPath || this.data.settings.storageDir;
    if (!dir || !fs.existsSync(dir)) return 0;
    try {
      return fs.readdirSync(dir).filter(n => !this._shouldIgnoreEntry(n)).length;
    } catch {
      return 0;
    }
  }

  migrateStorageDirectory(nextDir, moveFiles = true) {
    const oldDir = path.resolve(this.data.settings.storageDir);
    const rawTarget = String(nextDir || '').trim();
    if (!rawTarget) return { ok: false, error: '目标目录无效' };
    const targetDir = this.resolveEffectiveStorageDir(rawTarget);
    const usedDesktopHiddenVault = this.isDesktopHiddenVault(targetDir);
    if (isSamePath(oldDir, targetDir)) {
      this.hideDesktopVaultOnWindows(targetDir);
      return { ok: true, movedCount: 0, errors: [], storageDir: targetDir, usedDesktopHiddenVault, settings: this.getSettings() };
    }

    if (moveFiles && (isSubPath(oldDir, targetDir) || isSubPath(targetDir, oldDir))) {
      return { ok: false, error: '新目录与原目录存在父子包含关系，无法一键迁移，请先选择独立目录或选择「仅切换目录」' };
    }

    fs.mkdirSync(targetDir, { recursive: true });
    // Apply hidden attributes BEFORE moving files so Windows Desktop never flashes a visible folder
    this.hideDesktopVaultOnWindows(targetDir);
    let movedCount = 0;
    const errors = [];

    if (moveFiles) {

      const oldKey = normalizeDirKey(oldDir);
      const newKey = normalizeDirKey(targetDir);
      const oldVault = this.data.vaults[oldKey] || { files: {} };
      const newVault = this.data.vaults[newKey] || { files: {} };
      const oldFilesMeta = { ...(oldVault.files || {}) };
      const nextFilesMeta = { ...(newVault.files || {}) };

      if (fs.existsSync(oldDir)) {
        const entries = fs.readdirSync(oldDir).filter(n => !this._shouldIgnoreEntry(n));
        for (const name of entries) {
          const srcFull = path.join(oldDir, name);
          const destFull = getUniquePath(targetDir, name);
          const finalName = path.basename(destFull);
          try {
            safeMoveSync(srcFull, destFull);
            movedCount++;
            // Re-map exact key & any subfolder child keys into the new vault
            const oldPrefix = name + '/';
            const newPrefix = finalName + '/';
            if (oldFilesMeta[name]) {
              nextFilesMeta[finalName] = oldFilesMeta[name];
              delete oldFilesMeta[name];
            }
            for (const [k, v] of Object.entries(oldFilesMeta)) {
              if (k.startsWith(oldPrefix)) {
                nextFilesMeta[newPrefix + k.slice(oldPrefix.length)] = v;
                delete oldFilesMeta[k];
              }
            }
          } catch (err) {
            errors.push({ name, error: err?.message || String(err) });
          }
        }
      }

      this.data.vaults[oldKey] = { files: oldFilesMeta };
      this.data.vaults[newKey] = { files: nextFilesMeta };

      // Clean up empty hidden desktop vault if user migrated away from Desktop
      if (this.isDesktopHiddenVault(oldDir)) {
        try {
          if (fs.existsSync(oldDir) && fs.readdirSync(oldDir).length === 0) {
            if (process.platform === 'win32') {
              try { execFileSync('attrib.exe', ['-H', '-S', oldDir], { windowsHide: true, stdio: 'ignore' }); } catch {}
            }
            fs.rmdirSync(oldDir);
          }
        } catch {}
      }
    }

    this.data.settings.storageDir = targetDir;
    this.ensureStorageDir();
    this.save();
    return {
      ok: true,
      movedCount,
      errors,
      storageDir: targetDir,
      usedDesktopHiddenVault,
      settings: this.getSettings(),
    };
  }

  ensureStorageDir() {
    try {
      fs.mkdirSync(this.data.settings.storageDir, { recursive: true });
      this.hideDesktopVaultOnWindows(this.data.settings.storageDir);
      if (this.data.settings.organizeBySubfolders) {
        this.syncTagSubfolders();
      }
    } catch (err) {
      console.error('[DeskTagStorage] ensureStorageDir failed:', err);
    }
  }

  syncTagSubfolders() {
    if (!this.data.settings.organizeBySubfolders) return;
    const root = this.data.settings.storageDir;
    if (!root || isSamePath(root, this.desktopDir)) return;
    fs.mkdirSync(root, { recursive: true });

    // 1. Ensure every tag has its own physical folder in storageDir
    for (const tag of this.data.tags) {
      const sub = path.join(root, sanitizeFolderName(tag.name));
      try { fs.mkdirSync(sub, { recursive: true }); } catch {}
    }

    // 2. Migrate any already-tagged root files into their matching tag subfolders
    const vault = this._getVault();
    const tagById = new Map(this.data.tags.map(t => [t.id, t]));
    let changed = false;

    for (const [relKey, meta] of Object.entries({ ...vault.files })) {
      if (!meta || !meta.tagId || !tagById.has(meta.tagId)) continue;
      const curFull = path.join(root, ...relKey.split('/'));
      if (!fs.existsSync(curFull)) continue;
      const destDir = this._targetDirForTag(meta.tagId);
      if (isSamePath(path.dirname(curFull), destDir)) continue;
      if (isSamePath(curFull, destDir) || isSubPath(curFull, destDir)) continue;
      try {
        const destPath = getUniquePath(destDir, path.basename(curFull));
        safeMoveSync(curFull, destPath);
        const nextRel = this._relKey(destPath);
        vault.files[nextRel] = meta;
        delete vault.files[relKey];
        const tag = tagById.get(meta.tagId);
        if (tag && Array.isArray(tag.order)) {
          tag.order = tag.order.map(k => (k === relKey ? nextRel : k));
        }
        changed = true;
      } catch (err) {
        console.error('[DeskTagStorage] migrate file to subfolder failed:', err);
      }
    }

    if (changed) this.save();
  }

  getSettings() {
    return {
      ...this.data.settings,
      desktopDir: this.desktopDir,
      isDesktopHiddenVault: this.isDesktopHiddenVault(this.data.settings.storageDir),
      platform: process.platform,
    };
  }

  updateSettings(patch) {
    if (!patch || typeof patch !== 'object') return this.getSettings();
    const s = this.data.settings;
    if (typeof patch.storageDir === 'string' && patch.storageDir.trim()) {
      s.storageDir = this.resolveEffectiveStorageDir(patch.storageDir);
      this.ensureStorageDir();
    }
    if (typeof patch.language === 'string' && ['auto', 'zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'de', 'es'].includes(patch.language)) {
      s.language = patch.language;
    }
    if (patch.dropAction === 'move' || patch.dropAction === 'copy') s.dropAction = patch.dropAction;
    const prevSub = !!s.organizeBySubfolders;
    if (typeof patch.organizeBySubfolders === 'boolean') s.organizeBySubfolders = patch.organizeBySubfolders;
    if (s.organizeBySubfolders && (!prevSub || (typeof patch.storageDir === 'string' && patch.storageDir.trim()))) {
      this.syncTagSubfolders();
    }
    if (patch.dockEdge === 'left' || patch.dockEdge === 'right' || patch.dockEdge === 'top') s.dockEdge = patch.dockEdge;
    if (typeof patch.edgeAutoPopup === 'boolean') s.edgeAutoPopup = patch.edgeAutoPopup;
    if (patch.edgeTriggerScope === 'block-fullscreen' || patch.edgeTriggerScope === 'block-maximized' || patch.edgeTriggerScope === 'desktop-only') {
      s.edgeTriggerScope = patch.edgeTriggerScope;
    }
    if (patch.triggerZoneMode === 'hint' || patch.triggerZoneMode === 'center' || patch.triggerZoneMode === 'full') {
      s.triggerZoneMode = patch.triggerZoneMode;
      if (patch.triggerZoneMode === 'hint' && typeof patch.showEdgeHint !== 'boolean') {
        s.showEdgeHint = true;
      }
    }
    if (Number.isFinite(Number(patch.edgeTriggerWidth))) {
      s.edgeTriggerWidth = Math.max(2, Math.min(20, Math.round(Number(patch.edgeTriggerWidth))));
    }
    if (Number.isFinite(Number(patch.edgeTriggerDelayMs))) {
      s.edgeTriggerDelayMs = Math.max(0, Math.min(500, Math.round(Number(patch.edgeTriggerDelayMs))));
    }
    if (Number.isFinite(Number(patch.autoHideDelayMs))) {
      s.autoHideDelayMs = Math.max(40, Math.min(1500, Math.round(Number(patch.autoHideDelayMs))));
    }
    if (typeof patch.showEdgeHint === 'boolean') s.showEdgeHint = patch.showEdgeHint;
    if (Number.isFinite(Number(patch.edgeHintOffsetRatio))) {
      s.edgeHintOffsetRatio = Math.max(0.05, Math.min(0.95, Number(patch.edgeHintOffsetRatio)));
    }
    if (patch.monitorMode === 'primary' || patch.monitorMode === 'active') s.monitorMode = patch.monitorMode;
    if (typeof patch.openAtLogin === 'boolean') s.openAtLogin = patch.openAtLogin;
    if (typeof patch.enableShortcut === 'boolean') s.enableShortcut = patch.enableShortcut;
    if (typeof patch.skipDesktopShortcuts === 'boolean') s.skipDesktopShortcuts = patch.skipDesktopShortcuts;
    if (typeof patch.autoWatchDesktop === 'boolean') s.autoWatchDesktop = patch.autoWatchDesktop;
    if (typeof patch.enableCalendar === 'boolean') s.enableCalendar = patch.enableCalendar;
    if (typeof patch.pinned === 'boolean') s.pinned = patch.pinned;
    if (patch.viewMode === 'large' || patch.viewMode === 'small' || patch.viewMode === 'list') {
      s.viewMode = patch.viewMode;
    }
    if (patch.viewModes && typeof patch.viewModes === 'object' && !Array.isArray(patch.viewModes)) {
      if (!s.viewModes || typeof s.viewModes !== 'object' || Array.isArray(s.viewModes)) {
        s.viewModes = {};
      }
      for (const [k, v] of Object.entries(patch.viewModes)) {
        if (k && (v === 'large' || v === 'small' || v === 'list')) {
          s.viewModes[String(k)] = v;
        }
      }
    }
    if (Number.isFinite(Number(patch.bubbleWidth))) {
      const bw = Math.round(Number(patch.bubbleWidth));
      s.bubbleWidth = bw <= 0 ? 0 : Math.max(400, Math.min(2600, bw));
    }
    if (Number.isFinite(Number(patch.topBubbleWidth))) {
      const tw = Math.round(Number(patch.topBubbleWidth));
      s.topBubbleWidth = tw <= 0 ? 0 : Math.max(400, Math.min(3400, tw));
    }
    if (Number.isFinite(Number(patch.topBubbleHeight))) {
      const th = Math.round(Number(patch.topBubbleHeight));
      s.topBubbleHeight = th <= 0 ? 0 : Math.max(360, Math.min(1800, th));
    }
    this.save();
    return this.getSettings();
  }

  getTags() {
    return this.data.tags.map(t => ({
      ...t,
      isDefault: DEFAULT_TAG_IDS.has(t.id),
      order: Array.isArray(t.order) ? t.order.slice() : [],
      extensions: parseExtensions(t.extensions || []),
    }));
  }

  exportConfigBackup() {
    const vault = this._getVault();
    return {
      app: 'Tuck In',
      format: 'tuckin-config-backup',
      schemaVersion: this.data.version || 5,
      exportedAt: new Date().toISOString(),
      platform: process.platform,
      settings: { ...this.data.settings },
      tags: this.data.tags.map(t => ({
        id: t.id,
        name: t.name,
        color: t.color,
        extensions: parseExtensions(t.extensions || []),
        order: Array.isArray(t.order) ? t.order.slice() : [],
      })),
      linkedFolders: (this.data.linkedFolders || []).map(lf => ({
        id: lf.id,
        name: lf.name,
        dirPath: lf.dirPath,
        addedAt: lf.addedAt,
      })),
      calendarTodos: this.getCalendarTodos(),
      activeVaultFiles: { ...(vault.files || {}) },
    };
  }

  importConfigBackup(rawObj) {
    if (!rawObj || typeof rawObj !== 'object') {
      return { ok: false, error: '配置文件格式无效' };
    }
    const hasTags = Array.isArray(rawObj.tags) && rawObj.tags.length > 0;
    const hasSettings = rawObj.settings && typeof rawObj.settings === 'object';
    if (!hasTags && !hasSettings) {
      return { ok: false, error: '未在文件中找到 Tuck In 的标签或偏好配置' };
    }

    // Save a safety snapshot before importing
    try {
      if (fs.existsSync(this.storePath)) {
        fs.copyFileSync(this.storePath, this.storePath + '.before-import.bak');
      }
    } catch {}

    const prevStorageDir = this.data.settings.storageDir;
    let keptLocalDir = false;

    if (hasSettings) {
      const incoming = { ...rawObj.settings };
      // On a new computer, keep local storageDir if exported directory does not exist here
      if (!incoming.storageDir || typeof incoming.storageDir !== 'string' || !fs.existsSync(incoming.storageDir)) {
        incoming.storageDir = prevStorageDir;
        keptLocalDir = true;
      }
      this.data.settings = {
        ...this.data.settings,
        ...incoming,
        storageDir: this.resolveEffectiveStorageDir(incoming.storageDir),
      };
    }

    if (hasTags) {
      const sanitizedTags = [];
      const seenIds = new Set();
      for (const t of rawObj.tags) {
        if (!t || typeof t !== 'object' || !t.id) continue;
        const id = String(t.id);
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const col = typeof t.color === 'string' && /^#[0-9a-f]{6}$/i.test(t.color.trim())
          ? t.color.trim().toLowerCase()
          : '#38bdf8';
        sanitizedTags.push({
          id,
          name: String(t.name || '未命名标签').trim() || '未命名标签',
          color: col,
          extensions: parseExtensions(t.extensions || []),
          order: Array.isArray(t.order) ? t.order.map(String) : [],
        });
      }
      for (const dt of DEFAULT_COLOR_TAGS) {
        if (!seenIds.has(dt.id)) {
          sanitizedTags.push({ ...dt, extensions: [...(dt.extensions || [])], order: [] });
        }
      }
      if (sanitizedTags.length) {
        this.data.tags = sanitizedTags;
      }
    }

    // Merge file tag metadata (supports both portable backup `activeVaultFiles` and raw `desktag-store.json` `vaults`)
    let incomingFiles = null;
    if (rawObj.activeVaultFiles && typeof rawObj.activeVaultFiles === 'object') {
      incomingFiles = rawObj.activeVaultFiles;
    } else if (rawObj.vaults && typeof rawObj.vaults === 'object') {
      const firstVault = Object.values(rawObj.vaults)[0];
      if (firstVault && firstVault.files && typeof firstVault.files === 'object') {
        incomingFiles = firstVault.files;
      }
    }
    if (incomingFiles) {
      const vault = this._getVault();
      vault.files = { ...vault.files, ...incomingFiles };
    }

    if (Array.isArray(rawObj.linkedFolders)) {
      const existing = new Set((this.data.linkedFolders || []).map(x => normalizeDirKey(x.dirPath)));
      for (const lf of rawObj.linkedFolders) {
        if (!lf || !lf.dirPath) continue;
        const resolved = path.resolve(String(lf.dirPath));
        const key = normalizeDirKey(resolved);
        if (existing.has(key)) continue;
        existing.add(key);
        this.data.linkedFolders.push({
          id: String(lf.id || `link_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`),
          name: String(lf.name || path.basename(resolved) || '本地文件夹').trim(),
          dirPath: resolved,
          addedAt: Number(lf.addedAt) || Date.now(),
        });
      }
    }

    if (rawObj.calendarTodos && typeof rawObj.calendarTodos === 'object' && !Array.isArray(rawObj.calendarTodos)) {
      if (!this.data.calendarTodos || typeof this.data.calendarTodos !== 'object') this.data.calendarTodos = {};
      for (const [dateKey, items] of Object.entries(rawObj.calendarTodos)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !Array.isArray(items)) continue;
        const cur = Array.isArray(this.data.calendarTodos[dateKey]) ? this.data.calendarTodos[dateKey] : [];
        const existingIds = new Set(cur.map(x => x.id));
        for (const it of items) {
          if (!it || !it.text) continue;
          const id = String(it.id || `td_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`);
          if (existingIds.has(id)) continue;
          existingIds.add(id);
          cur.push({
            id,
            text: String(it.text).trim(),
            done: !!it.done,
            remindTime: /^\d{2}:\d{2}$/.test(String(it.remindTime || '')) ? String(it.remindTime) : '',
            notified: !!it.notified,
            createdAt: Number(it.createdAt) || Date.now(),
          });
        }
        if (cur.length) this.data.calendarTodos[dateKey] = cur;
      }
    }

    this.ensureStorageDir();
    this.save();
    return {
      ok: true,
      keptLocalDir,
      tagCount: this.data.tags.length,
      storageDir: this.data.settings.storageDir,
    };
  }

  // ============================================================================
  // Perpetual Calendar Todos & Timed Reminders
  // ============================================================================
  getCalendarTodos() {
    if (!this.data.calendarTodos || typeof this.data.calendarTodos !== 'object') {
      this.data.calendarTodos = {};
    }
    const out = {};
    for (const [k, arr] of Object.entries(this.data.calendarTodos)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(k) && Array.isArray(arr) && arr.length) {
        out[k] = arr.map(x => ({ ...x }));
      }
    }
    return out;
  }

  addCalendarTodo(dateStr, text, remindTime = '') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) {
      return { ok: false, error: '日期格式无效' };
    }
    const cleanText = String(text || '').trim();
    if (!cleanText) return { ok: false, error: '待办内容不能为空' };
    const cleanTime = /^\d{2}:\d{2}$/.test(String(remindTime || '').trim()) ? String(remindTime).trim() : '';
    if (!this.data.calendarTodos || typeof this.data.calendarTodos !== 'object') {
      this.data.calendarTodos = {};
    }
    if (!Array.isArray(this.data.calendarTodos[dateStr])) {
      this.data.calendarTodos[dateStr] = [];
    }
    const todo = {
      id: `td_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      text: cleanText,
      done: false,
      remindTime: cleanTime,
      notified: false,
      createdAt: Date.now(),
    };
    this.data.calendarTodos[dateStr].push(todo);
    this.save();
    return { ok: true, todo, calendarTodos: this.getCalendarTodos() };
  }

  toggleCalendarTodo(dateStr, todoId) {
    const arr = this.data.calendarTodos?.[dateStr];
    if (!Array.isArray(arr)) return { ok: false };
    const item = arr.find(x => x.id === todoId);
    if (!item) return { ok: false };
    item.done = !item.done;
    this.save();
    return { ok: true, todo: { ...item }, calendarTodos: this.getCalendarTodos() };
  }

  updateCalendarTodo(dateStr, todoId, patch = {}) {
    const arr = this.data.calendarTodos?.[dateStr];
    if (!Array.isArray(arr)) return { ok: false };
    const item = arr.find(x => x.id === todoId);
    if (!item) return { ok: false };
    if (typeof patch.text === 'string' && patch.text.trim()) {
      item.text = patch.text.trim();
    }
    if (typeof patch.remindTime === 'string') {
      const cleanTime = /^\d{2}:\d{2}$/.test(patch.remindTime.trim()) ? patch.remindTime.trim() : '';
      if (cleanTime !== item.remindTime) {
        item.remindTime = cleanTime;
        item.notified = false;
      }
    }
    if (typeof patch.done === 'boolean') item.done = patch.done;
    this.save();
    return { ok: true, todo: { ...item }, calendarTodos: this.getCalendarTodos() };
  }

  snoozeCalendarTodo(dateStr, todoId, minutes = 10) {
    const arr = this.data.calendarTodos?.[dateStr];
    if (!Array.isArray(arr)) return { ok: false };
    const idx = arr.findIndex(x => x.id === todoId);
    if (idx < 0) return { ok: false };
    const item = arr[idx];
    const mins = Math.max(1, Math.min(180, Number(minutes) || 10));
    const target = new Date(Date.now() + mins * 60000);
    const nextDateStr = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
    const nextHHMM = `${String(target.getHours()).padStart(2, '0')}:${String(target.getMinutes()).padStart(2, '0')}`;

    item.remindTime = nextHHMM;
    item.notified = false;
    item.done = false;

    if (nextDateStr !== dateStr) {
      arr.splice(idx, 1);
      if (arr.length === 0) delete this.data.calendarTodos[dateStr];
      if (!Array.isArray(this.data.calendarTodos[nextDateStr])) {
        this.data.calendarTodos[nextDateStr] = [];
      }
      this.data.calendarTodos[nextDateStr].push(item);
    }

    this.save();
    return {
      ok: true,
      dateStr: nextDateStr,
      remindTime: nextHHMM,
      todo: { ...item },
      calendarTodos: this.getCalendarTodos(),
    };
  }

  deleteCalendarTodo(dateStr, todoId) {
    const arr = this.data.calendarTodos?.[dateStr];
    if (!Array.isArray(arr)) return { ok: false };
    const idx = arr.findIndex(x => x.id === todoId);
    if (idx < 0) return { ok: false };
    arr.splice(idx, 1);
    if (arr.length === 0) delete this.data.calendarTodos[dateStr];
    this.save();
    return { ok: true, calendarTodos: this.getCalendarTodos() };
  }

  consumeDueReminders(dateStr, nowHHMM) {
    const arr = this.data.calendarTodos?.[dateStr];
    if (!Array.isArray(arr) || !arr.length) return [];
    const due = [];
    let changed = false;
    for (const item of arr) {
      if (!item.done && item.remindTime && !item.notified && item.remindTime <= nowHHMM) {
        item.notified = true;
        due.push({ ...item, dateStr });
        changed = true;
      }
    }
    if (changed) this.save();
    return due;
  }

  getLinkedFolderById(linkId) {
    return (this.data.linkedFolders || []).find(f => f.id === linkId) || null;
  }

  getLinkedFolders() {
    if (!Array.isArray(this.data.linkedFolders)) this.data.linkedFolders = [];
    return this.data.linkedFolders.map(lf => {
      let exists = false;
      let itemCount = 0;
      try {
        if (lf.dirPath && fs.existsSync(lf.dirPath) && fs.statSync(lf.dirPath).isDirectory()) {
          exists = true;
          itemCount = fs.readdirSync(lf.dirPath).filter(n => !this._shouldIgnoreEntry(n)).length;
        }
      } catch {}
      return {
        id: lf.id,
        name: lf.name,
        dirPath: lf.dirPath,
        addedAt: lf.addedAt || 0,
        exists,
        itemCount,
      };
    });
  }

  addLinkedFolder(dirPath, aliasName = '') {
    if (!dirPath || typeof dirPath !== 'string') return { ok: false, error: '路径无效' };
    const resolved = path.resolve(dirPath.trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return { ok: false, error: '所选路径不是有效文件夹' };
    }
    if (!Array.isArray(this.data.linkedFolders)) this.data.linkedFolders = [];
    const existing = this.data.linkedFolders.find(f => isSamePath(f.dirPath, resolved));
    if (existing) {
      return { ok: true, existed: true, folder: existing };
    }
    const baseName = path.basename(resolved) || resolved;
    const folder = {
      id: `link_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: String(aliasName || '').trim() || baseName,
      dirPath: resolved,
      addedAt: Date.now(),
    };
    this.data.linkedFolders.push(folder);
    this.save();
    return { ok: true, existed: false, folder };
  }

  renameLinkedFolder(linkId, nextName) {
    const f = this.getLinkedFolderById(linkId);
    if (!f) return { ok: false, error: '映射文件夹不存在' };
    const clean = String(nextName || '').trim();
    if (!clean) return { ok: false, error: '名称不能为空' };
    // Rename display alias only — never touches the actual OS directory name!
    f.name = clean;
    this.save();
    return { ok: true, folder: f };
  }

  removeLinkedFolder(linkId) {
    if (!Array.isArray(this.data.linkedFolders)) return { ok: false };
    const idx = this.data.linkedFolders.findIndex(f => f.id === linkId);
    if (idx < 0) return { ok: false, error: '映射文件夹不存在' };
    // Unmaps only — never deletes or alters any local files!
    const [removed] = this.data.linkedFolders.splice(idx, 1);
    this.save();
    return { ok: true, removed };
  }

  _resolveLinkedSubDir(folder, subRel = '') {
    const root = path.resolve(folder.dirPath);
    const cleanSub = String(subRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleanSub) return { root, target: root, subRel: '' };
    const target = path.resolve(root, ...cleanSub.split('/').filter(Boolean));
    const relCheck = path.relative(root, target);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      return { root, target: root, subRel: '' };
    }
    return { root, target, subRel: relCheck.split(path.sep).join('/') };
  }

  listLinkedFolderFiles(linkId, subRel = '') {
    const folder = this.getLinkedFolderById(linkId);
    if (!folder) return { ok: false, error: '映射文件夹不存在', files: [] };
    if (!fs.existsSync(folder.dirPath)) {
      return { ok: false, missing: true, error: '该本地目录暂不可访问（可能已移动或外接硬盘未连接）', folder, files: [], subRel: '' };
    }
    const { root, target, subRel: safeSub } = this._resolveLinkedSubDir(folder, subRel);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      return { ok: false, error: '子目录不存在', folder, files: [], subRel: '' };
    }

    let entries = [];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch (err) {
      return { ok: false, error: err?.message || '无权限读取此目录', folder, files: [], subRel: safeSub };
    }

    const files = [];
    for (const d of entries) {
      if (this._shouldIgnoreEntry(d.name)) continue;
      const fullPath = path.join(target, d.name);
      let stat;
      try { stat = fs.statSync(fullPath); } catch { continue; }
      const isDirectory = stat.isDirectory();
      const relFromLinkRoot = path.relative(root, fullPath).split(path.sep).join('/');
      const cls = classifyFile(d.name, isDirectory);
      files.push({
        id: `${linkId}::${relFromLinkRoot}`,
        relPath: relFromLinkRoot,
        fullPath,
        name: d.name,
        isDirectory,
        isAppFolder: false,
        childItems: null,
        category: cls.category,
        categoryLabel: cls.label,
        ext: cls.ext,
        size: isDirectory ? 0 : stat.size,
        mtimeMs: stat.mtimeMs,
        birthtimeMs: stat.birthtimeMs || stat.mtimeMs,
        addedAt: stat.mtimeMs,
        tagId: null,
        originPath: null,
        linkId,
      });
    }

    // Folders first, then newest modified
    files.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return (b.mtimeMs || 0) - (a.mtimeMs || 0);
    });

    return { ok: true, folder, subRel: safeSub, currentDir: target, files };
  }

  ingestIntoLinkedFolder(linkId, subRel, filePaths, modeOverride = null) {
    const folder = this.getLinkedFolderById(linkId);
    if (!folder || !fs.existsSync(folder.dirPath)) {
      return { ok: false, error: '映射目录不可访问' };
    }
    const { target: destDir } = this._resolveLinkedSubDir(folder, subRel);
    const action = modeOverride || this.data.settings.dropAction || 'move';
    const added = [];
    const errors = [];

    for (const rawPath of (filePaths || [])) {
      if (!rawPath || typeof rawPath !== 'string') continue;
      const src = path.resolve(rawPath);
      if (!fs.existsSync(src)) continue;
      if (isSamePath(src, destDir) || isSubPath(src, destDir) || isSamePath(path.dirname(src), destDir)) continue;
      try {
        const destPath = getUniquePath(destDir, path.basename(src));
        if (action === 'copy') safeCopySync(src, destPath);
        else safeMoveSync(src, destPath);
        added.push({ fullPath: destPath, name: path.basename(destPath) });
      } catch (err) {
        errors.push({ path: src, error: err?.message || String(err) });
      }
    }
    return { ok: true, added, errors };
  }

  renameLinkedFileOnDisk(linkId, relPath, newName) {
    const folder = this.getLinkedFolderById(linkId);
    if (!folder) return { ok: false, error: '映射目录不存在' };
    const root = path.resolve(folder.dirPath);
    const oldFull = path.resolve(root, ...String(relPath || '').split('/').filter(Boolean));
    const relCheck = path.relative(root, oldFull);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck) || !fs.existsSync(oldFull)) {
      return { ok: false, error: '原文件不存在' };
    }
    const cleanName = sanitizeFolderName(newName);
    if (!cleanName) return { ok: false, error: '文件名无效' };
    const newFull = path.join(path.dirname(oldFull), cleanName);
    if (isSamePath(oldFull, newFull)) return { ok: true, relPath };
    if (fs.existsSync(newFull)) return { ok: false, error: '目标文件名已存在' };
    try {
      fs.renameSync(oldFull, newFull);
      return { ok: true, relPath: path.relative(root, newFull).split(path.sep).join('/') };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  _getVault() {
    const key = normalizeDirKey(this.data.settings.storageDir);
    if (!this.data.vaults[key]) {
      this.data.vaults[key] = { files: {} };
    }
    if (!this.data.vaults[key].files || typeof this.data.vaults[key].files !== 'object') {
      this.data.vaults[key].files = {};
    }
    return this.data.vaults[key];
  }

  _relKey(fullPath) {
    const rel = path.relative(this.data.settings.storageDir, fullPath);
    return rel.split(path.sep).join('/');
  }

  _shouldIgnoreEntry(name) {
    if (!name) return true;
    const low = name.toLowerCase();
    if (IGNORED_NAMES.has(low)) return true;
    if (name.startsWith('~$')) return true;
    if (name.startsWith('.') && low !== '.env') return true;
    return false;
  }

  listFiles() {
    const root = this.data.settings.storageDir;
    this.ensureStorageDir();
    const vault = this._getVault();
    const tagById = new Map(this.data.tags.map(t => [t.id, t]));
    const tagByFolderName = new Map(
      this.data.tags.map(t => [sanitizeFolderName(t.name).toLowerCase(), t])
    );

    const results = [];
    const seenKeys = new Set();

    const pushEntry = (fullPath, entryName, stat, inferredTagId = null) => {
      const relKey = this._relKey(fullPath);
      seenKeys.add(relKey);
      const isDirectory = stat.isDirectory();
      const meta = vault.files[relKey] || {};
      let tagId = meta.tagId || inferredTagId || null;
      if (tagId && !tagById.has(tagId)) tagId = null;

      // Persist inferred subfolder tag into metadata so counts/sorting stay consistent
      if (!meta.tagId && inferredTagId && tagById.has(inferredTagId)) {
        vault.files[relKey] = { ...meta, tagId: inferredTagId, addedAt: meta.addedAt || stat.birthtimeMs || stat.mtimeMs };
      }

      const cls = classifyFile(entryName, isDirectory);
      let isAppFolder = false;
      let childItems = null;
      if (isDirectory && (tagId === 'tag_indigo' || meta.isAppFolder)) {
        try {
          const kids = fs.readdirSync(fullPath, { withFileTypes: true })
            .filter(d => !this._shouldIgnoreEntry(d.name))
            .map(d => {
              const kf = path.join(fullPath, d.name);
              let kst;
              try { kst = fs.statSync(kf); } catch { return null; }
              const kcls = classifyFile(d.name, kst.isDirectory());
              return {
                relPath: this._relKey(kf),
                fullPath: kf,
                name: d.name,
                isDirectory: kst.isDirectory(),
                category: kcls.category,
                categoryLabel: kcls.label,
                ext: kcls.ext,
                size: kst.isDirectory() ? 0 : kst.size,
                mtimeMs: kst.mtimeMs,
              };
            })
            .filter(Boolean);
          if (kids.length > 0 || meta.isAppFolder || tagId === 'tag_indigo') {
            isAppFolder = true;
            childItems = kids;
          }
        } catch {}
      }

      results.push({
        id: relKey,
        relPath: relKey,
        fullPath,
        name: entryName,
        isDirectory,
        isAppFolder,
        childItems,
        category: isAppFolder ? 'app-folder' : cls.category,
        categoryLabel: isAppFolder ? '应用分组' : cls.label,
        ext: cls.ext,
        size: isDirectory ? 0 : stat.size,
        mtimeMs: stat.mtimeMs,
        birthtimeMs: stat.birthtimeMs || stat.mtimeMs,
        addedAt: meta.addedAt || stat.birthtimeMs || stat.mtimeMs,
        tagId,
        originPath: meta.originPath || null,
        systemIconKey: meta.systemIconKey || null,
      });
    };

    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return [];
    }

    for (const dirent of entries) {
      if (this._shouldIgnoreEntry(dirent.name)) continue;
      const fullPath = path.join(root, dirent.name);
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }

      // If subfolder organization is ON and this folder matches a tag name, scan its children as tagged items
      const matchedTag = stat.isDirectory() ? tagByFolderName.get(dirent.name.toLowerCase()) : null;
      if (this.data.settings.organizeBySubfolders && matchedTag) {
        let subEntries = [];
        try {
          subEntries = fs.readdirSync(fullPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subEntries) {
          if (this._shouldIgnoreEntry(sub.name)) continue;
          const subFull = path.join(fullPath, sub.name);
          let subStat;
          try {
            subStat = fs.statSync(subFull);
          } catch {
            continue;
          }
          pushEntry(subFull, sub.name, subStat, matchedTag.id);
        }
        continue;
      }

      pushEntry(fullPath, dirent.name, stat, null);
    }

    // Prune stale metadata keys for files that were deleted externally
    let pruned = false;
    for (const k of Object.keys(vault.files)) {
      if (!seenKeys.has(k)) {
        delete vault.files[k];
        pruned = true;
      }
    }
    if (pruned) this.save();

    return results;
  }

  addCustomTag(color, name = '', extensions = []) {
    const cleanColor = String(color || '#38bdf8').trim().toLowerCase();
    const cleanName = String(name || '').trim();
    const cleanExts = parseExtensions(extensions);
    // Allow creating a new custom suffix tag even if color was used before when name/extensions are explicitly given
    if (!cleanName && !cleanExts.length) {
      const existing = this.data.tags.find(t => t.color.toLowerCase() === cleanColor);
      if (existing) return { ...existing, isDefault: DEFAULT_TAG_IDS.has(existing.id) };
    }
    const tag = {
      id: 'tag_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      name: cleanName || (cleanExts.length ? cleanExts.slice(0, 2).join(' ') : `自定义分类 ${this.data.tags.length + 1}`),
      color: cleanColor,
      order: [],
      extensions: cleanExts,
    };
    this.data.tags.push(tag);
    if (this.data.settings.organizeBySubfolders && !isSamePath(this.data.settings.storageDir, this.desktopDir)) {
      try {
        fs.mkdirSync(path.join(this.data.settings.storageDir, sanitizeFolderName(tag.name)), { recursive: true });
      } catch {}
    }
    this.save();
    return { ...tag, isDefault: false };
  }

  setTagExtensions(tagId, extensions) {
    const tag = this.data.tags.find(t => t.id === tagId);
    if (!tag) return { ok: false, error: '标签不存在' };
    tag.extensions = parseExtensions(extensions);
    this.save();
    return { ok: true, tag: { ...tag, isDefault: DEFAULT_TAG_IDS.has(tag.id) } };
  }

  resetTagExtensions(tagId) {
    const tag = this.data.tags.find(t => t.id === tagId);
    if (!tag) return { ok: false, error: '标签不存在' };
    tag.extensions = [...(DEFAULT_TAG_EXTENSIONS[tag.id] || [])];
    this.save();
    return { ok: true, tag: { ...tag, isDefault: DEFAULT_TAG_IDS.has(tag.id) } };
  }

  findMatchedSuffixTag(filePath) {
    const base = path.basename(filePath || '');
    const ext = path.extname(base).toLowerCase();
    if (!ext) return null;
    const orderedTags = [
      ...this.data.tags.filter(t => !DEFAULT_TAG_IDS.has(t.id)),
      ...this.data.tags.filter(t => DEFAULT_TAG_IDS.has(t.id)),
    ];
    for (const t of orderedTags) {
      const exts = parseExtensions(t.extensions || []);
      if (exts.includes(ext)) return t.id;
    }
    // Bonus: if a custom tag name itself explicitly writes ".xxx", match it too!
    for (const t of orderedTags) {
      if (DEFAULT_TAG_IDS.has(t.id)) continue;
      const nameExts = String(t.name || '').toLowerCase().match(/\.[a-z0-9_+-]{1,24}/g) || [];
      if (nameExts.includes(ext)) return t.id;
    }
    return null;
  }

  resolveAutoTagForFile(filePath, isDirectory = false, fallbackTagId = 'tag_red') {
    const validIds = new Set(this.data.tags.map(t => t.id));
    const fallback = validIds.has(fallbackTagId) ? fallbackTagId : (this.data.tags[0]?.id || null);
    const base = path.basename(filePath || '');
    const ext = path.extname(base).toLowerCase();

    // Priority 1: Explicit suffix rules (custom tags checked first, then default tags using their edited suffix lists!)
    const matchedTag = this.findMatchedSuffixTag(filePath);
    if (matchedTag) return matchedTag;

    // Directories without custom rule go to 归档备份 (or fallback)
    if (isDirectory && !APP_EXTS.has(ext)) {
      return validIds.has('tag_purple') ? 'tag_purple' : fallback;
    }

    return fallback;
  }

  registerSystemIconShortcut(sysKey, targetTagId, createdFullPath) {
    const def = SYSTEM_DESKTOP_ICONS[sysKey];
    if (!def || !createdFullPath) return;
    const vault = this._getVault();
    const relKey = this._relKey(createdFullPath);
    vault.files[relKey] = {
      tagId: targetTagId || 'tag_indigo',
      addedAt: Date.now(),
      originPath: `system-icon://${def.guid}`,
      systemIconKey: def.key,
    };
    this.save();
  }

  getTargetPathForSystemIcon(sysKey, targetTagId = 'tag_indigo') {
    const def = SYSTEM_DESKTOP_ICONS[sysKey];
    if (!def) return null;
    const destDir = this._targetDirForTag(targetTagId || 'tag_indigo');
    return getUniquePath(destDir, def.fileName);
  }

  shouldSkipAutoDesktopFile(fullPath) {
    if (!fullPath) return true;
    const base = path.basename(fullPath);
    if (this._shouldIgnoreEntry(base)) return true;
    if (isSamePath(fullPath, this.data.settings.storageDir)) return true;
    if (isSubPath(fullPath, this.data.settings.storageDir)) return true;
    const ext = path.extname(base).toLowerCase();
    if (TEMP_DOWNLOAD_EXTS.has(ext)) return true;
    if (this.data.settings.skipDesktopShortcuts && SHORTCUT_EXTS.has(ext)) return true;
    return false;
  }

  autoIngestDesktopPath(fullPath, opts = {}) {
    if (isSamePath(this.desktopDir, this.data.settings.storageDir)) {
      return { ok: false, skipped: true };
    }
    if (!fullPath || !fs.existsSync(fullPath)) return { ok: false, skipped: true };
    if (this.shouldSkipAutoDesktopFile(fullPath)) return { ok: false, skipped: true };

    let isDir = false;
    try { isDir = fs.statSync(fullPath).isDirectory(); } catch { return { ok: false, skipped: true }; }
    const matchedSuffixTag = isDir ? null : this.findMatchedSuffixTag(fullPath);
    if (opts.requireMatchedSuffix && !matchedSuffixTag) {
      return { ok: false, skipped: true };
    }
    const tagId = matchedSuffixTag || this.resolveAutoTagForFile(fullPath, isDir, 'tag_red');
    const tag = this.data.tags.find(t => t.id === tagId);
    const res = this.ingestExternalFiles([fullPath], tagId, 'move', { replaceExistingShortcut: true });
    return { ...res, tagId, tagName: tag?.name || '未归类', fileName: path.basename(fullPath) };
  }

  autoIngestPublicDesktopPath(fullPath, opts = {}) {
    const pubDir = this.getPublicDesktopDir();
    if (!pubDir || !fullPath || !fs.existsSync(fullPath)) return { ok: false, skipped: true };
    if (!isSubPath(pubDir, fullPath)) return { ok: false, skipped: true };
    if (this.shouldSkipAutoDesktopFile(fullPath)) return { ok: false, skipped: true };

    let isDir = false;
    try { isDir = fs.statSync(fullPath).isDirectory(); } catch { return { ok: false, skipped: true }; }
    const matchedSuffixTag = isDir ? null : this.findMatchedSuffixTag(fullPath);
    if (opts.requireMatchedSuffix && !matchedSuffixTag) {
      return { ok: false, skipped: true };
    }
    const tagId = matchedSuffixTag || this.resolveAutoTagForFile(fullPath, isDir, 'tag_indigo');
    const tag = this.data.tags.find(t => t.id === tagId);

    // Deduplicate: if this Public Desktop item was already copied into the vault and still exists, don't copy again!
    const vault = this._getVault();
    const root = this.data.settings.storageDir;
    for (const [relKey, meta] of Object.entries(vault.files || {})) {
      if (meta && meta.originPath && isSamePath(meta.originPath, fullPath)) {
        const existingFull = path.join(root, ...relKey.split('/'));
        if (fs.existsSync(existingFull)) {
          return {
            ok: true,
            alreadyCopied: true,
            fullPath,
            tagId: meta.tagId || tagId,
            tagName: (this.data.tags.find(t => t.id === (meta.tagId || tagId))?.name) || tag?.name || '应用',
            fileName: path.basename(fullPath),
          };
        }
      }
    }

    // Safely copy into vault first (Public Desktop removal requires explicit UAC elevation)
    const copyRes = this.ingestExternalFiles([fullPath], tagId, 'copy', { replaceExistingShortcut: true });
    if (copyRes?.added?.length) {
      const addedRel = copyRes.added[0].relPath;
      if (addedRel && vault.files[addedRel]) {
        vault.files[addedRel].originPath = fullPath;
        this.save();
      }
      return {
        ok: true,
        copied: true,
        fullPath,
        tagId,
        tagName: tag?.name || '应用',
        fileName: path.basename(fullPath),
      };
    }
    return { ok: false, errors: copyRes?.errors || [] };
  }

  renameTag(tagId, nextName) {
    const tag = this.data.tags.find(t => t.id === tagId);
    if (!tag) return { ok: false, error: '标签不存在' };
    const clean = String(nextName || '').trim();
    if (!clean) return { ok: false, error: '名称不能为空' };

    const oldName = tag.name;
    tag.name = clean;

    // If organizeBySubfolders is enabled, rename matching subfolder if it exists
    if (this.data.settings.organizeBySubfolders && oldName !== clean) {
      const oldDirName = sanitizeFolderName(oldName);
      const newDirName = sanitizeFolderName(clean);
      if (oldDirName.toLowerCase() !== newDirName.toLowerCase()) {
        const oldDir = path.join(this.data.settings.storageDir, oldDirName);
        const newDir = path.join(this.data.settings.storageDir, newDirName);
        if (fs.existsSync(oldDir) && !fs.existsSync(newDir)) {
          try {
            fs.renameSync(oldDir, newDir);
            const vault = this._getVault();
            const prefixOld = oldDirName + '/';
            const prefixNew = newDirName + '/';
            const nextFiles = {};
            for (const [k, v] of Object.entries(vault.files)) {
              if (k.startsWith(prefixOld)) {
                nextFiles[prefixNew + k.slice(prefixOld.length)] = v;
              } else {
                nextFiles[k] = v;
              }
            }
            vault.files = nextFiles;
            tag.order = (tag.order || []).map(k => (k.startsWith(prefixOld) ? prefixNew + k.slice(prefixOld.length) : k));
          } catch (err) {
            console.error('[DeskTagStorage] rename subfolder failed:', err);
          }
        }
      }
    }

    this.save();
    return { ok: true, tag: { ...tag, isDefault: DEFAULT_TAG_IDS.has(tag.id) } };
  }

  deleteCustomTag(tagId) {
    if (DEFAULT_TAG_IDS.has(tagId)) {
      return { ok: false, error: '默认颜色标签不可删除' };
    }
    const idx = this.data.tags.findIndex(t => t.id === tagId);
    if (idx < 0) return { ok: false, error: '标签不存在' };
    const removed = this.data.tags[idx];
    this.data.tags.splice(idx, 1);

    const vault = this._getVault();
    const root = this.data.settings.storageDir;

    // If subfolder mode is ON, safely move any files inside the deleted tag's subfolder back to root
    if (this.data.settings.organizeBySubfolders && !isSamePath(root, this.desktopDir)) {
      const subDirName = sanitizeFolderName(removed.name);
      const subDir = path.join(root, subDirName);
      if (fs.existsSync(subDir)) {
        try {
          for (const entry of fs.readdirSync(subDir)) {
            if (this._shouldIgnoreEntry(entry)) continue;
            const srcFull = path.join(subDir, entry);
            const oldRel = this._relKey(srcFull);
            const destFull = getUniquePath(root, entry);
            safeMoveSync(srcFull, destFull);
            const newRel = this._relKey(destFull);
            const prevMeta = vault.files[oldRel] || {};
            delete vault.files[oldRel];
            delete prevMeta.tagId;
            vault.files[newRel] = prevMeta;
          }
          // Remove subfolder only if now empty
          if (fs.readdirSync(subDir).length === 0) {
            fs.rmdirSync(subDir);
          }
        } catch (err) {
          console.error('[DeskTagStorage] cleanup deleted tag subfolder failed:', err);
        }
      }
    }

    for (const meta of Object.values(vault.files)) {
      if (meta && meta.tagId === tagId) {
        delete meta.tagId;
      }
    }
    this.save();
    return { ok: true, removed };
  }

  saveTagOrder(tagId, orderedRelPaths) {
    const tag = this.data.tags.find(t => t.id === tagId);
    if (!tag) return { ok: false };
    tag.order = Array.isArray(orderedRelPaths) ? orderedRelPaths.map(String) : [];
    this.save();
    return { ok: true };
  }

  reorderTags(orderedIds) {
    if (!Array.isArray(orderedIds) || !orderedIds.length) return { ok: false };
    const byId = new Map(this.data.tags.map(t => [t.id, t]));
    const next = [];
    const seen = new Set();
    for (const id of orderedIds) {
      const t = byId.get(id);
      if (t && !seen.has(id)) {
        next.push(t);
        seen.add(id);
      }
    }
    for (const t of this.data.tags) {
      if (!seen.has(t.id)) next.push(t);
    }
    this.data.tags = next;
    this.save();
    return { ok: true, tags: this.getTags() };
  }

  mergeAppsIntoFolder(sourceRelPath, targetRelPath, folderName = '应用合集') {
    const root = this.data.settings.storageDir;
    const srcFull = path.join(root, ...String(sourceRelPath).split('/'));
    const tgtFull = path.join(root, ...String(targetRelPath).split('/'));
    if (!fs.existsSync(srcFull) || !fs.existsSync(tgtFull)) {
      return { ok: false, error: '文件已不存在' };
    }
    if (isSamePath(srcFull, tgtFull) || isSubPath(srcFull, tgtFull)) {
      return { ok: false, error: '不能合并到自身' };
    }

    const vault = this._getVault();
    const srcMeta = vault.files[sourceRelPath] || {};
    const tgtMeta = vault.files[targetRelPath] || {};
    const tagId = tgtMeta.tagId || srcMeta.tagId || 'tag_indigo';
    const tgtStat = fs.statSync(tgtFull);

    try {
      let folderFull;
      let folderRel;

      if (tgtStat.isDirectory()) {
        // Drop app into an existing app folder
        folderFull = tgtFull;
        folderRel = targetRelPath;
        const destSrc = getUniquePath(folderFull, path.basename(srcFull));
        safeMoveSync(srcFull, destSrc);
        delete vault.files[sourceRelPath];
        vault.files[folderRel] = { ...tgtMeta, tagId, isAppFolder: true };
      } else {
        // Combine two apps into a brand-new folder right inside the same directory
        const parentDir = path.dirname(tgtFull);
        folderFull = getUniquePath(parentDir, sanitizeFolderName(folderName));
        fs.mkdirSync(folderFull, { recursive: true });
        const destTgt = getUniquePath(folderFull, path.basename(tgtFull));
        const destSrc = getUniquePath(folderFull, path.basename(srcFull));
        safeMoveSync(tgtFull, destTgt);
        safeMoveSync(srcFull, destSrc);
        delete vault.files[targetRelPath];
        delete vault.files[sourceRelPath];
        folderRel = this._relKey(folderFull);
        vault.files[folderRel] = {
          tagId,
          addedAt: Date.now(),
          isAppFolder: true,
        };
        // Replace target's slot in custom order with the new folder
        const tag = this.data.tags.find(t => t.id === tagId);
        if (tag && Array.isArray(tag.order)) {
          tag.order = tag.order
            .filter(k => k !== sourceRelPath)
            .map(k => (k === targetRelPath ? folderRel : k));
        }
      }

      this.save();
      return { ok: true, folderRelPath: folderRel, folderName: path.basename(folderFull) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  mergeAppsIntoFolderBatch(sourceRelPaths, targetRelPath, folderName = '应用合集') {
    const list = Array.isArray(sourceRelPaths)
      ? [...new Set(sourceRelPaths.map(String))].filter(r => r && r !== targetRelPath)
      : [];
    if (!list.length) return { ok: false, error: '没有可合并的项' };
    let folderRel = targetRelPath;
    let finalName = folderName;
    let movedCount = 0;
    for (const srcRel of list) {
      const res = this.mergeAppsIntoFolder(srcRel, folderRel, folderName);
      if (res?.ok) {
        folderRel = res.folderRelPath || folderRel;
        finalName = res.folderName || finalName;
        movedCount++;
      }
    }
    return movedCount > 0
      ? { ok: true, movedCount, folderRelPath: folderRel, folderName: finalName }
      : { ok: false, error: '合并分组失败' };
  }

  removeItemFromAppFolder(childRelPath) {
    const root = this.data.settings.storageDir;
    const childFull = path.join(root, ...String(childRelPath).split('/'));
    if (!fs.existsSync(childFull)) return { ok: false, error: '文件不存在' };
    const folderFull = path.dirname(childFull);
    const parentDir = path.dirname(folderFull);
    if (!isSubPath(root, folderFull)) return { ok: false, error: '不在分组文件夹内' };

    const vault = this._getVault();
    const folderRel = this._relKey(folderFull);
    const folderMeta = vault.files[folderRel] || {};
    const tagId = folderMeta.tagId || 'tag_indigo';

    try {
      const destFull = getUniquePath(parentDir, path.basename(childFull));
      safeMoveSync(childFull, destFull);
      const newRel = this._relKey(destFull);
      vault.files[newRel] = { tagId, addedAt: Date.now() };

      // Auto-remove app folder if now empty
      const remaining = fs.readdirSync(folderFull).filter(n => !this._shouldIgnoreEntry(n));
      if (remaining.length === 0) {
        try { fs.rmdirSync(folderFull); } catch {}
        delete vault.files[folderRel];
      }
      this.save();
      return { ok: true, relPath: newRel, folderRemoved: remaining.length === 0 };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  ungroupAppFolder(folderRelPath) {
    const root = this.data.settings.storageDir;
    const folderFull = path.join(root, ...String(folderRelPath).split('/'));
    if (!fs.existsSync(folderFull)) return { ok: false, error: '文件夹不存在' };
    const parentDir = path.dirname(folderFull);
    const vault = this._getVault();
    const folderMeta = vault.files[folderRelPath] || {};
    const tagId = folderMeta.tagId || 'tag_indigo';

    try {
      const entries = fs.readdirSync(folderFull);
      for (const entry of entries) {
        if (this._shouldIgnoreEntry(entry)) continue;
        const srcFull = path.join(folderFull, entry);
        const destFull = getUniquePath(parentDir, entry);
        safeMoveSync(srcFull, destFull);
        vault.files[this._relKey(destFull)] = { tagId, addedAt: Date.now() };
      }
      const left = fs.readdirSync(folderFull).filter(n => !this._shouldIgnoreEntry(n));
      if (left.length === 0) {
        try { fs.rmdirSync(folderFull); } catch {}
      }
      delete vault.files[folderRelPath];
      this.save();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  _targetDirForTag(tagId) {
    const root = this.data.settings.storageDir;
    if (!this.data.settings.organizeBySubfolders || !tagId) return root;
    const tag = this.data.tags.find(t => t.id === tagId);
    if (!tag) return root;
    const sub = path.join(root, sanitizeFolderName(tag.name));
    fs.mkdirSync(sub, { recursive: true });
    return sub;
  }

  assignFileTag(relPath, tagId) {
    const root = this.data.settings.storageDir;
    const currentFull = path.join(root, ...String(relPath).split('/'));
    if (!fs.existsSync(currentFull)) {
      return { ok: false, error: '文件已不存在' };
    }

    const vault = this._getVault();
    const prevMeta = vault.files[relPath] || {};
    let nextRel = relPath;

    if (this.data.settings.organizeBySubfolders) {
      const destDir = this._targetDirForTag(tagId);
      if (!isSamePath(path.dirname(currentFull), destDir)) {
        const destPath = getUniquePath(destDir, path.basename(currentFull));
        safeMoveSync(currentFull, destPath);
        nextRel = this._relKey(destPath);
        delete vault.files[relPath];
      }
    }

    vault.files[nextRel] = {
      ...prevMeta,
      tagId: tagId || null,
      addedAt: prevMeta.addedAt || Date.now(),
    };
    if (!tagId) delete vault.files[nextRel].tagId;

    this.save();
    return { ok: true, relPath: nextRel };
  }

  assignFilesTag(relPaths, tagId) {
    const list = Array.isArray(relPaths) ? [...new Set(relPaths.map(String))].filter(Boolean) : [];
    if (!list.length) return { ok: false, movedCount: 0, relPaths: [], errors: [] };

    const root = this.data.settings.storageDir;
    const vault = this._getVault();
    const movedRelPaths = [];
    const errors = [];

    for (const relPath of list) {
      const currentFull = path.join(root, ...relPath.split('/'));
      if (!fs.existsSync(currentFull)) {
        errors.push({ relPath, error: '文件已不存在' });
        continue;
      }
      try {
        const prevMeta = vault.files[relPath] || {};
        let nextRel = relPath;

        if (this.data.settings.organizeBySubfolders) {
          const destDir = this._targetDirForTag(tagId);
          if (!isSamePath(path.dirname(currentFull), destDir)) {
            const destPath = getUniquePath(destDir, path.basename(currentFull));
            safeMoveSync(currentFull, destPath);
            nextRel = this._relKey(destPath);
            delete vault.files[relPath];
          }
        }

        vault.files[nextRel] = {
          ...prevMeta,
          tagId: tagId || null,
          addedAt: prevMeta.addedAt || Date.now(),
        };
        if (!tagId) delete vault.files[nextRel].tagId;

        // Clean stale order reference from previous tags if path changed
        if (nextRel !== relPath) {
          for (const t of this.data.tags) {
            if (Array.isArray(t.order) && t.order.includes(relPath)) {
              t.order = t.order.filter(k => k !== relPath);
            }
          }
        }
        movedRelPaths.push(nextRel);
      } catch (err) {
        errors.push({ relPath, error: err?.message || String(err) });
      }
    }

    this.save();
    return { ok: movedRelPaths.length > 0, movedCount: movedRelPaths.length, relPaths: movedRelPaths, errors };
  }

  ingestExternalFiles(filePaths, tagId = null, modeOverride = null, opts = {}) {
    const root = this.data.settings.storageDir;
    this.ensureStorageDir();
    const vault = this._getVault();
    const action = modeOverride || this.data.settings.dropAction || 'move';
    const destDir = this._targetDirForTag(tagId);
    const replaceExistingShortcut = !!opts.replaceExistingShortcut;

    const added = [];
    const errors = [];

    for (const rawPath of (filePaths || [])) {
      if (!rawPath || typeof rawPath !== 'string') continue;
      const src = path.resolve(rawPath);
      if (!fs.existsSync(src)) {
        errors.push({ path: src, error: '路径不存在' });
        continue;
      }

      // Guard: never move storageDir itself or a parent into itself
      if (isSamePath(src, root) || isSamePath(src, destDir) || isSubPath(src, destDir)) {
        errors.push({ path: src, error: '不能将保存目录自身拖入其中' });
        continue;
      }

      // If file is ALREADY inside storageDir, just re-tag / move subfolder!
      if (isSubPath(root, src)) {
        const existingRel = this._relKey(src);
        const res = this.assignFileTag(existingRel, tagId);
        if (res.ok) added.push({ relPath: res.relPath, existed: true });
        continue;
      }

      try {
        const baseName = path.basename(src);
        const ext = path.extname(baseName).toLowerCase();
        const exactDest = path.join(destDir, baseName);
        let replacedExisting = false;
        let destPath = null;

        // Deduplicate app shortcuts (.lnk / .url): when an app auto-updates and re-creates its
        // desktop shortcut with the same name, replace the existing vault shortcut in place
        // instead of creating "App (1).lnk", "App (2).lnk" duplicates!
        if (
          replaceExistingShortcut &&
          SHORTCUT_EXTS.has(ext) &&
          fs.existsSync(exactDest)
        ) {
          try {
            if (!fs.statSync(exactDest).isDirectory()) {
              destPath = exactDest;
              replacedExisting = true;
            }
          } catch {}
        }

        if (!destPath) {
          destPath = getUniquePath(destDir, baseName);
        }

        if (action === 'copy') {
          safeCopySync(src, destPath);
        } else if (replacedExisting) {
          try {
            fs.renameSync(src, destPath);
          } catch {
            fs.unlinkSync(destPath);
            safeMoveSync(src, destPath);
          }
        } else {
          safeMoveSync(src, destPath);
        }

        const relKey = this._relKey(destPath);
        const prevMeta = replacedExisting ? (vault.files[relKey] || {}) : {};
        vault.files[relKey] = {
          ...prevMeta,
          tagId: tagId || prevMeta.tagId || null,
          addedAt: prevMeta.addedAt || Date.now(),
          originPath: action === 'move' ? src : (prevMeta.originPath || null),
        };
        if (!vault.files[relKey].tagId) delete vault.files[relKey].tagId;
        added.push({ relPath: relKey, fullPath: destPath, action, replacedExisting });
      } catch (err) {
        errors.push({ path: src, error: err?.message || String(err) });
      }
    }

    this.save();
    return { ok: true, added, errors, action };
  }

  renameFileOnDisk(relPath, newName) {
    const root = this.data.settings.storageDir;
    const oldFull = path.join(root, ...String(relPath).split('/'));
    if (!fs.existsSync(oldFull)) return { ok: false, error: '文件不存在' };
    const clean = String(newName || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim();
    if (!clean) return { ok: false, error: '文件名不能为空' };

    const newFull = path.join(path.dirname(oldFull), clean);
    if (isSamePath(oldFull, newFull)) return { ok: true, relPath };
    if (fs.existsSync(newFull)) return { ok: false, error: '同目录下已存在同名文件' };

    try {
      fs.renameSync(oldFull, newFull);
      const vault = this._getVault();
      const newRel = this._relKey(newFull);
      if (vault.files[relPath]) {
        vault.files[newRel] = vault.files[relPath];
        delete vault.files[relPath];
      }
      for (const tag of this.data.tags) {
        if (Array.isArray(tag.order)) {
          tag.order = tag.order.map(k => (k === relPath ? newRel : k));
        }
      }
      this.save();
      return { ok: true, relPath: newRel, fullPath: newFull };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  restoreFileToOrigin(relPath) {
    const root = this.data.settings.storageDir;
    const currentFull = path.join(root, ...String(relPath).split('/'));
    if (!fs.existsSync(currentFull)) return { ok: false, error: '文件不存在' };
    const vault = this._getVault();
    const meta = vault.files[relPath];

    // Special case: Windows Desktop system icon (此电脑 / 回收站)
    if (meta?.systemIconKey && SYSTEM_DESKTOP_ICONS[meta.systemIconKey]) {
      const def = SYSTEM_DESKTOP_ICONS[meta.systemIconKey];
      try { fs.unlinkSync(currentFull); } catch {}
      delete vault.files[relPath];
      this.save();
      return { ok: true, restoredSystemIconGuid: def.guid, restoredName: def.name };
    }
    const targetDir = meta?.originPath ? path.dirname(meta.originPath) : this.desktopDir;
    const desiredName = meta?.originPath ? path.basename(meta.originPath) : path.basename(currentFull);
    try {
      fs.mkdirSync(targetDir, { recursive: true });
      const destPath = getUniquePath(targetDir, desiredName);
      safeMoveSync(currentFull, destPath);
      delete vault.files[relPath];
      this.save();
      return { ok: true, restoredTo: destPath };
    } catch (err) {
      // If origin was Windows Public Desktop (requires admin), fall back cleanly to current user's Desktop
      if (!isSamePath(targetDir, this.desktopDir)) {
        try {
          fs.mkdirSync(this.desktopDir, { recursive: true });
          const fallbackDest = getUniquePath(this.desktopDir, desiredName);
          safeMoveSync(currentFull, fallbackDest);
          delete vault.files[relPath];
          this.save();
          return { ok: true, restoredTo: fallbackDest };
        } catch (err2) {
          return { ok: false, error: err2?.message || String(err2) };
        }
      }
      return { ok: false, error: err?.message || String(err) };
    }
  }

  getPublicDesktopDir() {
    if (process.platform !== 'win32') return null;
    const pub = path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop');
    if (!fs.existsSync(pub)) return null;
    if (isSamePath(pub, this.desktopDir)) return null;
    return pub;
  }

  scanDesktopFiles() {
    const desktop = this.desktopDir;
    const publicDesktop = this.getPublicDesktopDir();
    const isSameAsVault = isSamePath(desktop, this.data.settings.storageDir);
    const skipShortcuts = !!this.data.settings.skipDesktopShortcuts;
    const items = [];

    const scanOneDir = (dirPath, isPublic) => {
      if (!dirPath || !fs.existsSync(dirPath)) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const dirent of entries) {
        if (this._shouldIgnoreEntry(dirent.name)) continue;
        const fullPath = path.join(dirPath, dirent.name);
        if (isSamePath(fullPath, this.data.settings.storageDir)) continue;
        const ext = path.extname(dirent.name).toLowerCase();
        if (skipShortcuts && SHORTCUT_EXTS.has(ext)) continue;

        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const cls = classifyFile(dirent.name, stat.isDirectory());
        items.push({
          fullPath,
          name: dirent.name,
          isDirectory: stat.isDirectory(),
          isPublicDesktop: !!isPublic,
          category: cls.category,
          categoryLabel: cls.label,
          ext: cls.ext,
          size: stat.isDirectory() ? 0 : stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    };

    scanOneDir(desktop, false);
    if (publicDesktop) scanOneDir(publicDesktop, true);

    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return { desktopDir: desktop, publicDesktopDir: publicDesktop, isSameAsVault, items };
  }

  organizeDesktopFiles({ filePaths = [], mode = 'auto', targetTagId = 'tag_red' } = {}) {
    if (isSamePath(this.desktopDir, this.data.settings.storageDir)) {
      return { ok: false, error: '当前保存目录就是桌面本身，请先在设置中指定一个独立的收纳保存目录。' };
    }
    const validIds = new Set(this.data.tags.map(t => t.id));
    const fallbackTag = validIds.has(targetTagId) ? targetTagId : (this.data.tags[0]?.id || null);
    const publicDesktop = this.getPublicDesktopDir();
    const vault = this._getVault();
    let movedCount = 0;
    const errors = [];
    const pendingAdminRemovals = [];

    for (const fullPath of filePaths) {
      if (!fs.existsSync(fullPath)) continue;
      let chosenTag = fallbackTag;
      if (mode === 'auto') {
        let isDir = false;
        try { isDir = fs.statSync(fullPath).isDirectory(); } catch {}
        chosenTag = this.resolveAutoTagForFile(fullPath, isDir, fallbackTag);
      }

      const isFromPublic = !!(publicDesktop && isSubPath(publicDesktop, fullPath));
      const res = this.ingestExternalFiles([fullPath], chosenTag, 'move', { replaceExistingShortcut: true });
      if (res.added?.length) {
        movedCount += res.added.length;
        continue;
      }

      // If Public Desktop denied direct delete (needs Windows UAC elevation):
      // copy safely into storageDir first, verify, and queue original path for one-shot UAC removal!
      if (isFromPublic && res.errors?.length) {
        const copyRes = this.ingestExternalFiles([fullPath], chosenTag, 'copy', { replaceExistingShortcut: true });
        if (copyRes.added?.length) {
          const addedRel = copyRes.added[0].relPath;
          if (addedRel && vault.files[addedRel]) {
            vault.files[addedRel].originPath = fullPath;
          }
          movedCount += copyRes.added.length;
          pendingAdminRemovals.push(fullPath);
          continue;
        }
      }

      if (res.errors?.length) errors.push(...res.errors);
    }

    if (pendingAdminRemovals.length) this.save();
    return { ok: true, movedCount, errors, pendingAdminRemovals };
  }
}

module.exports = {
  DeskTagStorage,
  DEFAULT_COLOR_TAGS,
  DEFAULT_TAG_IDS,
  DEFAULT_TAG_EXTENSIONS,
  SYSTEM_DESKTOP_ICONS,
  classifyFile,
};
