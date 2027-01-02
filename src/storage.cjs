'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const i18n = require('./i18n.js');
const {
  STAGE_PREFIX,
  CrossVolumeMoveError,
  safeMoveSync,
  safeMoveAsync,
  safeCopySync,
  safeReplaceFileSync,
  cleanupAbandonedStagingSync,
  getStagingDirForPair,
  getPayloadDir,
  readStageMeta,
  verifyStagingCompletenessSync,
  computeFileSha256Sync,
  resumePendingStageSync,
  resumePendingStageAsync,
  recoverShortcutReplaceSync,
} = require('./safe-move.cjs');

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

function formatMoveErrorItem(extra, err) {
  return {
    ...extra,
    error: err?.message || String(err),
    errorCode: err?.code || 'MOVE_FAILED',
    partial: !!err?.partial,
    rolledBack: !!err?.rolledBack,
    sourceIntact: err?.sourceIntact !== false,
    sourceDir: err?.sourceDir || extra.srcPath || extra.sourceDir || extra.path || null,
    targetDir: err?.targetDir || extra.destPath || extra.targetDir || null,
    stagingDir: err?.stagingDir || null,
    payloadDir: err?.payloadDir || (err?.stagingDir ? getPayloadDir(err.stagingDir) : null),
    quarantineDir: err?.quarantineDir || null,
    onlyInStaging: Array.isArray(err?.onlyInStaging) ? err.onlyInStaging : [],
    remainingInSource: Array.isArray(err?.remainingInSource) ? err.remainingInSource : [],
    recoveredToSource: Array.isArray(err?.recoveredToSource) ? err.recoveredToSource : [],
    restoreFailed: Array.isArray(err?.restoreFailed) ? err.restoreFailed : [],
    conflicts: Array.isArray(err?.conflicts) ? err.conflicts : [],
    missingInStaging: Array.isArray(err?.missingInStaging) ? err.missingInStaging : [],
    corruptedInStaging: Array.isArray(err?.corruptedInStaging) ? err.corruptedInStaging : [],
    addedInSource: Array.isArray(err?.addedInSource) ? err.addedInSource : [],
    modifiedInSource: Array.isArray(err?.modifiedInSource) ? err.modifiedInSource : [],
    failedEntries: Array.isArray(err?.failedEntries) ? err.failedEntries : [],
    lockedEntries: Array.isArray(err?.lockedEntries) ? err.lockedEntries : [],
    missingInTarget: Array.isArray(err?.missingInTarget) ? err.missingInTarget : [],
    corruptedInTarget: Array.isArray(err?.corruptedInTarget) ? err.corruptedInTarget : [],
    availableInQuarantine: Array.isArray(err?.availableInQuarantine) ? err.availableInQuarantine : [],
    oldBackupPath: err?.oldBackupPath || null,
    newStagingPath: err?.newStagingPath || null,
    expectedOldSha256: err?.expectedOldSha256 || null,
    expectedNewSha256: err?.expectedNewSha256 || null,
    oldRestored: !!err?.oldRestored,
    oldRestoreFailed: !!err?.oldRestoreFailed,
    oldBackupPreserved: !!err?.oldBackupPreserved,
  };
}

function isValidSha256Hex(s) {
  return typeof s === 'string' && /^[0-9a-f]{64}$/i.test(s);
}

function computePathDigestSummary(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) return null;
  const st = fs.lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    return 'REPARSE_SKIPPED';
  }
  if (st.isFile()) {
    const h = computeFileSha256Sync(targetPath);
    return `FILE:${h.size}:${h.sha256}`;
  }
  if (st.isDirectory()) {
    const entries = [];
    const walk = (cur, rel) => {
      for (const name of fs.readdirSync(cur).sort()) {
        const full = path.join(cur, name);
        const r = rel ? `${rel}/${name}` : name;
        const est = fs.lstatSync(full);
        if (est.isSymbolicLink()) {
          entries.push(`L:${r}`);
        } else if (est.isDirectory()) {
          entries.push(`D:${r}`);
          walk(full, r);
        } else if (est.isFile()) {
          const h = computeFileSha256Sync(full);
          entries.push(`F:${r}:${h.size}:${h.sha256}`);
        }
      }
    };
    walk(targetPath, '');
    return `DIR:${crypto.createHash('sha256').update(entries.join('\n')).digest('hex')}`;
  }
  return null;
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

    let sourceEntries = [];
    if (moveFiles) {
      try {
        if (!fs.existsSync(oldDir) || !fs.statSync(oldDir).isDirectory()) {
          throw Object.assign(new Error(`原收纳目录不可访问：${oldDir}`), { code: 'ENOENT' });
        }
        sourceEntries = fs.readdirSync(oldDir).filter(n => !this._shouldIgnoreEntry(n));
      } catch (enumErr) {
        const lang = this.data.settings.language || 'zh-CN';
        return {
          ok: false,
          partial: false,
          switchedStorageDir: false,
          movedCount: 0,
          errors: [{ name: path.basename(oldDir) || oldDir, errorCode: enumErr?.code || 'SOURCE_DIR_UNREACHABLE', error: enumErr?.message || String(enumErr) }],
          errorCode: 'SOURCE_DIR_UNREACHABLE',
          oldDir,
          targetDir,
          remainingInOldDir: [],
          storageDir: this.data.settings.storageDir,
          usedDesktopHiddenVault: false,
          settings: this.getSettings(),
          error: i18n.formatMoveText(lang, 'mvMigSourceUnreachable', { dir: oldDir }),
        };
      }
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

      for (const name of sourceEntries) {
        const srcFull = path.join(oldDir, name);
        const destFull = getUniquePath(targetDir, name);
        const finalName = path.basename(destFull);
        try {
          safeMoveSync(srcFull, destFull, {
            onStageInit: ({ stageDir }) => this.recordPendingMoveRecovery({
              kind: 'migrate', originOp: 'migrate', name, oldDir, newDir: targetDir, sourceDir: srcFull, targetDir: destFull, stagingDir: stageDir, phase: 'copy',
            }),
          });
          this.removePendingMoveRecovery(getStagingDirForPair(srcFull, destFull));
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
          errors.push(formatMoveErrorItem({ name, srcPath: srcFull, destPath: destFull }, err));
        }
      }

      this.data.vaults[oldKey] = { files: oldFilesMeta };
      this.data.vaults[newKey] = { files: nextFilesMeta };

      // Clean up empty hidden desktop vault ONLY if zero errors and directory is empty
      if (errors.length === 0 && this.isDesktopHiddenVault(oldDir)) {
        try {
          if (fs.existsSync(oldDir) && fs.readdirSync(oldDir).length === 0) {
            if (process.platform === 'win32') {
              try { execFileSync('attrib.exe', ['-H', '-S', oldDir], { windowsHide: true, stdio: 'ignore' }); } catch {}
            }
            fs.rmdirSync(oldDir);
          }
        } catch {}
      }

      if (errors.length > 0) {
        const remainingInOldDir = errors.map(e => e.name);
        const hasPartial = errors.some(e => e.partial);
        const hasUniqueStagedFiles = errors.some(e => e.partial || e.stagingDir || (e.onlyInStaging && e.onlyInStaging.length > 0));
        const stagingItems = errors.filter(e => e.stagingDir).map(e => ({
          name: e.name,
          sourceDir: e.sourceDir,
          targetDir: e.targetDir,
          stagingDir: e.stagingDir,
          onlyInStaging: e.onlyInStaging || [],
        }));
        for (const e of errors) {
          if (e.partial || e.stagingDir || e.quarantineDir) {
            const errorState = e.errorCode === 'QUARANTINE_CLEANUP_BLOCKED'
              ? 'quarantine-blocked'
              : (e.errorCode === 'SRC_MODIFIED_DURING_MOVE' && e.quarantineDir && (!e.stagingDir || e.stage === 'commit') ? 'quarantine-conflict' : null);
            try {
              this.recordPendingMoveRecovery({
                kind: 'migrate',
                originOp: 'migrate',
                errorState,
                name: e.name,
                oldDir,
                newDir: targetDir,
                sourceDir: e.sourceDir || path.join(oldDir, e.name),
                targetDir: e.targetDir || path.join(targetDir, e.name),
                stagingDir: e.stagingDir || null,
                quarantineDir: e.quarantineDir || null,
                onlyInStaging: e.onlyInStaging || [],
                remainingInSource: e.remainingInSource || [],
                errorCode: e.errorCode,
                error: e.error,
              });
            } catch (recErr) {
              console.error('[DeskTagStorage] recordPendingMoveRecovery failed:', recErr);
            }
          }
        }
        const sourceEmpty = fs.existsSync(oldDir)
          ? fs.readdirSync(oldDir).filter(n => !this._shouldIgnoreEntry(n)).length === 0
          : true;
        const switchedStorageDir = movedCount > 0;
        if (switchedStorageDir) {
          this.data.settings.storageDir = targetDir;
          this.ensureStorageDir();
        }
        this.save();
        const lang = this.data.settings.language || 'zh-CN';
        const detail = movedCount > 0
          ? i18n.formatMoveText(lang, 'mvMigPartialSwitched', { moved: movedCount, failed: errors.length })
          : hasUniqueStagedFiles
            ? i18n.formatMoveText(lang, 'mvMigFailedWithStaging', { failed: errors.length })
            : i18n.formatMoveText(lang, 'mvMigFailedNoSwitch', { failed: errors.length });
        return {
          ok: false,
          partial: movedCount > 0 || hasPartial || hasUniqueStagedFiles,
          hasUniqueStagedFiles,
          sourceEmpty,
          stagingItems,
          switchedStorageDir,
          movedCount,
          errors,
          oldDir,
          targetDir,
          remainingInOldDir,
          storageDir: this.data.settings.storageDir,
          usedDesktopHiddenVault: switchedStorageDir ? usedDesktopHiddenVault : false,
          settings: this.getSettings(),
          error: detail,
        };
      }
    }

    this.data.settings.storageDir = targetDir;
    this.ensureStorageDir();
    this.save();
    return {
      ok: true,
      partial: false,
      switchedStorageDir: true,
      movedCount,
      errors: [],
      oldDir,
      targetDir,
      remainingInOldDir: [],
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
    const vm = this.data.settings?.viewModes;
    if (vm && typeof vm === 'object') {
      const rootKey = `__link__:${linkId}`;
      const subPrefix = `${rootKey}/`;
      for (const k of Object.keys(vm)) {
        if (k === rootKey || k.startsWith(subPrefix)) delete vm[k];
      }
    }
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
        else {
          safeMoveSync(src, destPath, {
            onStageInit: ({ stageDir }) => this.recordPendingMoveRecovery({
              kind: 'linked-ingest',
              originOp: 'linked-ingest',
              linkId,
              subRel,
              name: path.basename(src),
              sourceDir: src,
              targetDir: destPath,
              stagingDir: stageDir,
              phase: 'copy',
            }),
          });
          this.removePendingMoveRecovery(getStagingDirForPair(src, destPath));
        }
        added.push({ fullPath: destPath, name: path.basename(destPath) });
      } catch (err) {
        const item = formatMoveErrorItem({ path: src, destPath: null }, err);
        errors.push({ path: src, error: item.error, ...item });
        if (item.partial || item.stagingDir || item.quarantineDir) {
          const errorState = item.errorCode === 'QUARANTINE_CLEANUP_BLOCKED'
            ? 'quarantine-blocked'
            : (item.errorCode === 'SRC_MODIFIED_DURING_MOVE' && item.quarantineDir && (!item.stagingDir || item.stage === 'commit') ? 'quarantine-conflict' : null);
          try {
            this.recordPendingMoveRecovery({
              kind: 'linked-ingest',
              originOp: 'linked-ingest',
              errorState,
              linkId,
              subRel,
              name: path.basename(src),
              sourceDir: item.sourceDir || src,
              targetDir: item.targetDir || destDir,
              stagingDir: item.stagingDir || null,
              quarantineDir: item.quarantineDir || null,
              onlyInStaging: item.onlyInStaging,
              remainingInSource: item.remainingInSource,
              errorCode: item.errorCode,
              error: item.error,
            });
          } catch (recErr) {
            console.error('[DeskTagStorage] recordPendingMoveRecovery failed:', recErr);
          }
        }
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

  async autoIngestDesktopPathAsync(fullPath, opts = {}) {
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
    const res = await this.ingestExternalFilesAsync([fullPath], tagId, 'move', { replaceExistingShortcut: true, signal: opts.signal });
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

      let destPath = null;
      try {
        const baseName = path.basename(src);
        const ext = path.extname(baseName).toLowerCase();
        const exactDest = path.join(destDir, baseName);
        let replacedExisting = false;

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
          safeReplaceFileSync(src, destPath, {
            onStageInit: (info) => this.recordPendingMoveRecovery({
              kind: 'shortcut-replace',
              originOp: 'shortcut-replace',
              name: path.basename(src),
              tagId: tagId || null,
              sourceDir: info.sourceDir || src,
              targetDir: info.targetDir || destPath,
              stagingDir: info.stageDir,
              newStagingPath: info.newStagingPath || null,
              oldBackupPath: info.oldBackupPath || null,
              quarantineDir: info.quarantineDir || null,
              expectedOldSha256: info.expectedOldSha256 || null,
              expectedNewSha256: info.expectedNewSha256 || null,
              sourceIdentity: info.sourceIdentity || null,
              phase: 'quarantine-init',
            }),
          });
          this.removePendingMoveRecovery(getStagingDirForPair(src, destPath));
        } else {
          safeMoveSync(src, destPath, {
            onStageInit: ({ stageDir }) => this.recordPendingMoveRecovery({
              kind: 'ingest', originOp: 'ingest', name: path.basename(src), tagId: tagId || null, sourceDir: src, targetDir: destPath, stagingDir: stageDir, phase: 'copy',
            }),
          });
          this.removePendingMoveRecovery(getStagingDirForPair(src, destPath));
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
        const item = formatMoveErrorItem({ path: src, destPath: destPath || null }, err);
        errors.push(item);
        if (err?.committed && destPath && isSubPath(root, destPath) && fs.existsSync(destPath)) {
          const relKey = this._relKey(destPath);
          const prevMeta = vault.files[relKey] || {};
          vault.files[relKey] = {
            ...prevMeta,
            tagId: tagId || prevMeta.tagId || null,
            addedAt: prevMeta.addedAt || Date.now(),
            originPath: action === 'move' ? src : (prevMeta.originPath || null),
          };
          if (!vault.files[relKey].tagId) delete vault.files[relKey].tagId;
        }
        if (item.partial || item.stagingDir || item.quarantineDir || item.oldBackupPath || item.newStagingPath) {
          const isShortcut = item.errorCode === 'SHORTCUT_REPLACE_COMMIT_FAILED' || !!(item.oldBackupPath || item.newStagingPath);
          const originOp = isShortcut ? 'shortcut-replace' : 'ingest';
          const errorState = item.errorCode === 'QUARANTINE_CLEANUP_BLOCKED'
            ? 'quarantine-blocked'
            : (item.errorCode === 'SRC_MODIFIED_DURING_MOVE' && item.quarantineDir && (!item.stagingDir || item.stage === 'commit') ? 'quarantine-conflict' : null);
          try {
            this.recordPendingMoveRecovery({
              kind: originOp,
              originOp,
              errorState,
              name: path.basename(src),
              tagId: tagId || null,
              sourceDir: item.sourceDir || src,
              targetDir: item.targetDir || destPath || null,
              stagingDir: item.stagingDir || item.newStagingPath || item.oldBackupPath || null,
              oldBackupPath: item.oldBackupPath || null,
              newStagingPath: item.newStagingPath || null,
              expectedOldSha256: item.expectedOldSha256 || null,
              expectedNewSha256: item.expectedNewSha256 || null,
              sourceIdentity: err?.sourceIdentity || null,
              committed: !!err?.committed,
              sourcePreserved: !!err?.sourcePreserved,
              oldBackupPreserved: !!err?.oldBackupPreserved,
              oldRestored: !!item.oldRestored,
              oldRestoreFailed: !!item.oldRestoreFailed,
              quarantineDir: item.quarantineDir || null,
              onlyInStaging: item.onlyInStaging,
              remainingInSource: item.remainingInSource,
              errorCode: item.errorCode,
              error: item.error,
            });
          } catch (recErr) {
            console.error('[DeskTagStorage] recordPendingMoveRecovery failed:', recErr);
          }
        } else if (destPath) {
          this.removePendingMoveRecovery(getStagingDirForPair(src, destPath));
        }
      }
    }

    this.save();
    const hasPartial = (added.length > 0 && errors.length > 0) || errors.some(e => e.partial);
    return { ok: errors.length === 0, partial: hasPartial, added, errors, action };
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
    const vault = this._getVault();
    const meta = vault.files[relPath];
    const targetDir = meta?.originPath ? path.dirname(meta.originPath) : this.desktopDir;
    const desiredName = meta?.originPath ? path.basename(meta.originPath) : path.basename(currentFull);

    // Item 4 bullet 2: If currentFull was already emptied/removed after a commit-failed restore,
    // allow resuming directly from the pending staging record!
    if (!fs.existsSync(currentFull)) {
      const pending = this._findPendingRecoveryForSource(currentFull, relPath, path.join(targetDir, desiredName));
      if (pending && pending.stagingDir && fs.existsSync(pending.stagingDir)) {
        try {
          const resumedTo = resumePendingStageSync(pending.stagingDir);
          delete vault.files[relPath];
          this.save();
          this.removePendingMoveRecovery(pending.opId || pending.stagingDir);
          return { ok: true, restoredTo: resumedTo, resumedFromStaging: true };
        } catch (rErr) {
          return {
            ok: false,
            ...formatMoveErrorItem({ relPath, sourceDir: currentFull, targetDir: pending.targetDir || path.join(targetDir, desiredName), stagingDir: pending.stagingDir }, rErr),
          };
        }
      }
      return { ok: false, error: '文件不存在' };
    }

    // Special case: Windows Desktop system icon (此电脑 / 回收站)
    if (meta?.systemIconKey && SYSTEM_DESKTOP_ICONS[meta.systemIconKey]) {
      const def = SYSTEM_DESKTOP_ICONS[meta.systemIconKey];
      try { fs.unlinkSync(currentFull); } catch {}
      delete vault.files[relPath];
      this.save();
      return { ok: true, restoredSystemIconGuid: def.guid, restoredName: def.name };
    }
    let attemptedDest = path.join(targetDir, desiredName);
    try {
      fs.mkdirSync(targetDir, { recursive: true });
      attemptedDest = getUniquePath(targetDir, desiredName);
      safeMoveSync(currentFull, attemptedDest, {
        onStageInit: ({ stageDir }) => this.recordPendingMoveRecovery({
          kind: 'restore', name: desiredName, relPath, sourceDir: currentFull, targetDir: attemptedDest, stagingDir: stageDir, phase: 'copy',
        }),
      });
      delete vault.files[relPath];
      this.save();
      this.removePendingMoveRecovery(getStagingDirForPair(currentFull, attemptedDest));
      return { ok: true, restoredTo: attemptedDest };
    } catch (err) {
      // STRICT M04 GUARD:
      const isCrossVolSourceOrPartialErr = !!(
        err?.isCrossVolumeMoveError && (
          err.partial ||
          err.hadPartialCleanup ||
          err.stage === 'source-cleanup' ||
          err.stage === 'rollback' ||
          err.stage === 'commit' ||
          err.stage === 'post-commit-verify' ||
          err.stage === 'verify' ||
          err.sourceIntact === false ||
          err.stagingDir ||
          err.quarantineDir ||
          (Array.isArray(err.onlyInStaging) && err.onlyInStaging.length > 0) ||
          (Array.isArray(err.restoreFailed) && err.restoreFailed.length > 0) ||
          (Array.isArray(err.conflicts) && err.conflicts.length > 0)
        )
      );
      const canFallbackToDesktop =
        !isSamePath(targetDir, this.desktopDir) &&
        !isCrossVolSourceOrPartialErr &&
        !err?.partial &&
        err?.sourceIntact !== false &&
        fs.existsSync(currentFull);

      if (canFallbackToDesktop) {
        try {
          fs.mkdirSync(this.desktopDir, { recursive: true });
          const fallbackDest = getUniquePath(this.desktopDir, desiredName);
          safeMoveSync(currentFull, fallbackDest, {
            onStageInit: ({ stageDir }) => this.recordPendingMoveRecovery({
              kind: 'restore', originOp: 'restore', name: desiredName, relPath, sourceDir: currentFull, targetDir: fallbackDest, stagingDir: stageDir, phase: 'copy',
            }),
          });
          delete vault.files[relPath];
          this.save();
          this.removePendingMoveRecovery(getStagingDirForPair(currentFull, fallbackDest));
          return { ok: true, restoredTo: fallbackDest, usedDesktopFallback: true };
        } catch (err2) {
          return {
            ok: false,
            ...formatMoveErrorItem({ relPath, sourceDir: currentFull, targetDir: attemptedDest }, err2),
          };
        }
      }
      const outErr = formatMoveErrorItem({ relPath, sourceDir: currentFull, targetDir: attemptedDest }, err);
      if (outErr.partial || outErr.stagingDir || outErr.quarantineDir) {
        const errorState = outErr.errorCode === 'QUARANTINE_CLEANUP_BLOCKED'
          ? 'quarantine-blocked'
          : (outErr.errorCode === 'SRC_MODIFIED_DURING_MOVE' && outErr.quarantineDir && (!outErr.stagingDir || outErr.stage === 'commit') ? 'quarantine-conflict' : null);
        try {
          this.recordPendingMoveRecovery({
            kind: 'restore',
            originOp: 'restore',
            errorState,
            name: desiredName,
            relPath,
            sourceDir: currentFull,
            targetDir: attemptedDest,
            stagingDir: outErr.stagingDir || null,
            quarantineDir: outErr.quarantineDir || null,
            onlyInStaging: outErr.onlyInStaging,
            remainingInSource: outErr.remainingInSource,
            errorCode: outErr.errorCode,
            error: outErr.error,
          });
        } catch (recErr) {
          console.error('[DeskTagStorage] recordPendingMoveRecovery failed:', recErr);
        }
      } else {
        this.removePendingMoveRecovery(getStagingDirForPair(currentFull, attemptedDest));
      }
      return { ok: false, ...outErr };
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

      // Public Desktop boundary: NEVER send Public Desktop originals into ordinary move-cleanup!
      // Always perform safe verified copy first, preserve original untouched, and queue for explicit UAC elevation.
      if (isFromPublic) {
        const copyRes = this.ingestExternalFiles([fullPath], chosenTag, 'copy', { replaceExistingShortcut: true });
        if (copyRes.added?.length) {
          const addedRel = copyRes.added[0].relPath;
          const vaultFullPath = copyRes.added[0].fullPath;
          if (addedRel && vault.files[addedRel]) {
            vault.files[addedRel].originPath = fullPath;
          }
          movedCount += copyRes.added.length;
          pendingAdminRemovals.push({
            fullPath,
            name: path.basename(fullPath),
            vaultRelPath: addedRel,
            vaultFullPath,
            digest: computePathDigestSummary(vaultFullPath),
          });
          continue;
        }
        if (copyRes.errors?.length) errors.push(...copyRes.errors);
        continue;
      }

      const res = this.ingestExternalFiles([fullPath], chosenTag, 'move', { replaceExistingShortcut: true });
      if (res.added?.length) {
        movedCount += res.added.length;
        continue;
      }

      if (res.errors?.length) errors.push(...res.errors);
    }

    if (pendingAdminRemovals.length) this.save();
    return {
      ok: errors.length === 0,
      partial: (movedCount > 0 && errors.length > 0) || errors.some(e => e.partial),
      movedCount,
      errors,
      pendingAdminRemovals,
    };
  }

  /**
   * Cooperative async counterparts using safeMoveAsync (yieldEveryMs=12) so Electron's
   * main-process event loop stays responsive during 10,000-file / multi-GB cross-volume moves.
   */
  async migrateStorageDirectoryAsync(nextDir, moveFiles = true, moveOpts = {}) {
    const oldDir = path.resolve(this.data.settings.storageDir);
    const rawTarget = String(nextDir || '').trim();
    if (!rawTarget) return { ok: false, error: '目标目录无效' };
    const targetDir = this.resolveEffectiveStorageDir(rawTarget);
    const usedDesktopHiddenVault = this.isDesktopHiddenVault(targetDir);
    if (isSamePath(oldDir, targetDir)) {
      this.hideDesktopVaultOnWindows(targetDir);
      return { ok: true, partial: false, switchedStorageDir: true, movedCount: 0, errors: [], oldDir, targetDir, remainingInOldDir: [], storageDir: targetDir, usedDesktopHiddenVault, settings: this.getSettings() };
    }
    if (moveFiles && (isSubPath(oldDir, targetDir) || isSubPath(targetDir, oldDir))) {
      return { ok: false, error: '新目录与原目录存在父子包含关系，无法一键迁移，请先选择独立目录或选择「仅切换目录」' };
    }

    let sourceEntries = [];
    if (moveFiles) {
      try {
        if (!fs.existsSync(oldDir) || !fs.statSync(oldDir).isDirectory()) {
          throw Object.assign(new Error(`原收纳目录不可访问：${oldDir}`), { code: 'ENOENT' });
        }
        sourceEntries = fs.readdirSync(oldDir).filter(n => !this._shouldIgnoreEntry(n));
      } catch (enumErr) {
        const lang = this.data.settings.language || 'zh-CN';
        return {
          ok: false,
          partial: false,
          switchedStorageDir: false,
          movedCount: 0,
          errors: [{ name: path.basename(oldDir) || oldDir, errorCode: enumErr?.code || 'SOURCE_DIR_UNREACHABLE', error: enumErr?.message || String(enumErr) }],
          errorCode: 'SOURCE_DIR_UNREACHABLE',
          oldDir,
          targetDir,
          remainingInOldDir: [],
          storageDir: this.data.settings.storageDir,
          usedDesktopHiddenVault: false,
          settings: this.getSettings(),
          error: i18n.formatMoveText(lang, 'mvMigSourceUnreachable', { dir: oldDir }),
        };
      }
    }

    fs.mkdirSync(targetDir, { recursive: true });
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

      for (const name of sourceEntries) {
        const srcFull = path.join(oldDir, name);
        const destFull = getUniquePath(targetDir, name);
        const finalName = path.basename(destFull);
        try {
          await safeMoveAsync(srcFull, destFull, {
            yieldEveryMs: 12,
            onStageInit: ({ stageDir }) => this.recordPendingMoveRecovery({
              kind: 'migrate', originOp: 'migrate', name, oldDir, newDir: targetDir, sourceDir: srcFull, targetDir: destFull, stagingDir: stageDir, phase: 'copy',
            }),
            ...moveOpts,
          });
          this.removePendingMoveRecovery(getStagingDirForPair(srcFull, destFull));
          movedCount++;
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
          errors.push(formatMoveErrorItem({ name, srcPath: srcFull, destPath: destFull }, err));
        }
      }

      this.data.vaults[oldKey] = { files: oldFilesMeta };
      this.data.vaults[newKey] = { files: nextFilesMeta };

      if (errors.length === 0 && this.isDesktopHiddenVault(oldDir)) {
        try {
          if (fs.existsSync(oldDir) && fs.readdirSync(oldDir).length === 0) {
            if (process.platform === 'win32') {
              try { execFileSync('attrib.exe', ['-H', '-S', oldDir], { windowsHide: true, stdio: 'ignore' }); } catch {}
            }
            fs.rmdirSync(oldDir);
          }
        } catch {}
      }

      if (errors.length > 0) {
        const remainingInOldDir = errors.map(e => e.name);
        const hasPartial = errors.some(e => e.partial);
        const hasUniqueStagedFiles = errors.some(e => e.partial || e.stagingDir || (e.onlyInStaging && e.onlyInStaging.length > 0));
        const stagingItems = errors.filter(e => e.stagingDir).map(e => ({
          name: e.name,
          sourceDir: e.sourceDir,
          targetDir: e.targetDir,
          stagingDir: e.stagingDir,
          onlyInStaging: e.onlyInStaging || [],
        }));
        for (const e of errors) {
          if (e.partial || e.stagingDir || e.quarantineDir) {
            const errorState = e.errorCode === 'QUARANTINE_CLEANUP_BLOCKED'
              ? 'quarantine-blocked'
              : (e.errorCode === 'SRC_MODIFIED_DURING_MOVE' && e.quarantineDir && (!e.stagingDir || e.stage === 'commit') ? 'quarantine-conflict' : null);
            try {
              this.recordPendingMoveRecovery({
                kind: 'migrate',
                originOp: 'migrate',
                errorState,
                name: e.name,
                oldDir,
                newDir: targetDir,
                sourceDir: e.sourceDir || path.join(oldDir, e.name),
                targetDir: e.targetDir || path.join(targetDir, e.name),
                stagingDir: e.stagingDir || null,
                quarantineDir: e.quarantineDir || null,
                onlyInStaging: e.onlyInStaging || [],
                remainingInSource: e.remainingInSource || [],
                errorCode: e.errorCode,
                error: e.error,
              });
            } catch (recErr) {
              console.error('[DeskTagStorage] recordPendingMoveRecovery failed:', recErr);
            }
          }
        }
        const sourceEmpty = fs.existsSync(oldDir)
          ? fs.readdirSync(oldDir).filter(n => !this._shouldIgnoreEntry(n)).length === 0
          : true;
        const switchedStorageDir = movedCount > 0;
        if (switchedStorageDir) {
          this.data.settings.storageDir = targetDir;
          this.ensureStorageDir();
        }
        this.save();
        const lang = this.data.settings.language || 'zh-CN';
        const detail = movedCount > 0
          ? i18n.formatMoveText(lang, 'mvMigPartialSwitched', { moved: movedCount, failed: errors.length })
          : hasUniqueStagedFiles
            ? i18n.formatMoveText(lang, 'mvMigFailedWithStaging', { failed: errors.length })
            : i18n.formatMoveText(lang, 'mvMigFailedNoSwitch', { failed: errors.length });
        return {
          ok: false,
          partial: movedCount > 0 || hasPartial || hasUniqueStagedFiles,
          hasUniqueStagedFiles,
          sourceEmpty,
          stagingItems,
          switchedStorageDir,
          movedCount,
          errors,
          oldDir,
          targetDir,
          remainingInOldDir,
          storageDir: this.data.settings.storageDir,
          usedDesktopHiddenVault: switchedStorageDir ? usedDesktopHiddenVault : false,
          settings: this.getSettings(),
          error: detail,
        };
      }
    }

    this.data.settings.storageDir = targetDir;
    this.ensureStorageDir();
    this.save();
    return {
      ok: true,
      partial: false,
      switchedStorageDir: true,
      movedCount,
      errors: [],
      oldDir,
      targetDir,
      remainingInOldDir: [],
      storageDir: targetDir,
      usedDesktopHiddenVault,
      settings: this.getSettings(),
    };
  }

  async ingestExternalFilesAsync(filePaths, tagId = null, modeOverride = null, opts = {}) {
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
      if (isSamePath(src, root) || isSamePath(src, destDir) || isSubPath(src, destDir)) {
        errors.push({ path: src, error: '不能将保存目录自身拖入其中' });
        continue;
      }
      if (isSubPath(root, src)) {
        const existingRel = this._relKey(src);
        const res = this.assignFileTag(existingRel, tagId);
        if (res.ok) added.push({ relPath: res.relPath, existed: true });
        continue;
      }

      let destPath = null;
      try {
        const baseName = path.basename(src);
        const ext = path.extname(baseName).toLowerCase();
        const exactDest = path.join(destDir, baseName);
        let replacedExisting = false;

        if (replaceExistingShortcut && SHORTCUT_EXTS.has(ext) && fs.existsSync(exactDest)) {
          try {
            if (!fs.statSync(exactDest).isDirectory()) {
              destPath = exactDest;
              replacedExisting = true;
            }
          } catch {}
        }
        if (!destPath) destPath = getUniquePath(destDir, baseName);

        if (action === 'copy') {
          safeCopySync(src, destPath);
        } else if (replacedExisting) {
          safeReplaceFileSync(src, destPath, {
            onStageInit: (info) => this.recordPendingMoveRecovery({
              kind: 'shortcut-replace',
              originOp: 'shortcut-replace',
              name: path.basename(src),
              tagId: tagId || null,
              sourceDir: info.sourceDir || src,
              targetDir: info.targetDir || destPath,
              stagingDir: info.stageDir,
              newStagingPath: info.newStagingPath || null,
              oldBackupPath: info.oldBackupPath || null,
              quarantineDir: info.quarantineDir || null,
              expectedOldSha256: info.expectedOldSha256 || null,
              expectedNewSha256: info.expectedNewSha256 || null,
              sourceIdentity: info.sourceIdentity || null,
              phase: 'quarantine-init',
            }),
          });
          this.removePendingMoveRecovery(getStagingDirForPair(src, destPath));
        } else {
          await safeMoveAsync(src, destPath, {
            yieldEveryMs: 12,
            signal: opts.signal,
            onStageInit: ({ stageDir }) => this.recordPendingMoveRecovery({
              kind: 'ingest', originOp: 'ingest', name: path.basename(src), tagId: tagId || null, sourceDir: src, targetDir: destPath, stagingDir: stageDir, phase: 'copy',
            }),
          });
          this.removePendingMoveRecovery(getStagingDirForPair(src, destPath));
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
        const item = formatMoveErrorItem({ path: src, destPath: destPath || null }, err);
        errors.push(item);
        if (err?.committed && destPath && isSubPath(root, destPath) && fs.existsSync(destPath)) {
          const relKey = this._relKey(destPath);
          const prevMeta = vault.files[relKey] || {};
          vault.files[relKey] = {
            ...prevMeta,
            tagId: tagId || prevMeta.tagId || null,
            addedAt: prevMeta.addedAt || Date.now(),
            originPath: action === 'move' ? src : (prevMeta.originPath || null),
          };
          if (!vault.files[relKey].tagId) delete vault.files[relKey].tagId;
        }
        if (item.partial || item.stagingDir || item.quarantineDir || item.oldBackupPath || item.newStagingPath) {
          const isShortcut = item.errorCode === 'SHORTCUT_REPLACE_COMMIT_FAILED' || !!(item.oldBackupPath || item.newStagingPath);
          const originOp = isShortcut ? 'shortcut-replace' : 'ingest';
          const errorState = item.errorCode === 'QUARANTINE_CLEANUP_BLOCKED'
            ? 'quarantine-blocked'
            : (item.errorCode === 'SRC_MODIFIED_DURING_MOVE' && item.quarantineDir && (!item.stagingDir || item.stage === 'commit') ? 'quarantine-conflict' : null);
          try {
            this.recordPendingMoveRecovery({
              kind: originOp,
              originOp,
              errorState,
              name: path.basename(src),
              tagId: tagId || null,
              sourceDir: item.sourceDir || src,
              targetDir: item.targetDir || destPath || null,
              stagingDir: item.stagingDir || item.newStagingPath || item.oldBackupPath || null,
              oldBackupPath: item.oldBackupPath || null,
              newStagingPath: item.newStagingPath || null,
              expectedOldSha256: item.expectedOldSha256 || null,
              expectedNewSha256: item.expectedNewSha256 || null,
              sourceIdentity: err?.sourceIdentity || null,
              committed: !!err?.committed,
              sourcePreserved: !!err?.sourcePreserved,
              oldBackupPreserved: !!err?.oldBackupPreserved,
              oldRestored: !!item.oldRestored,
              oldRestoreFailed: !!item.oldRestoreFailed,
              quarantineDir: item.quarantineDir || null,
              onlyInStaging: item.onlyInStaging,
              remainingInSource: item.remainingInSource,
              errorCode: item.errorCode,
              error: item.error,
            });
          } catch (recErr) {
            console.error('[DeskTagStorage] recordPendingMoveRecovery failed:', recErr);
          }
        } else if (destPath) {
          this.removePendingMoveRecovery(getStagingDirForPair(src, destPath));
        }
      }
    }

    this.save();
    const hasPartial = (added.length > 0 && errors.length > 0) || errors.some(e => e.partial);
    return { ok: errors.length === 0, partial: hasPartial, added, errors, action };
  }

  async restoreFileToOriginAsync(relPath, moveOpts = {}) {
    const root = this.data.settings.storageDir;
    const currentFull = path.join(root, ...String(relPath).split('/'));
    const vault = this._getVault();
    const meta = vault.files[relPath];
    const targetDir = meta?.originPath ? path.dirname(meta.originPath) : this.desktopDir;
    const desiredName = meta?.originPath ? path.basename(meta.originPath) : path.basename(currentFull);

    if (!fs.existsSync(currentFull)) {
      const pending = this._findPendingRecoveryForSource(currentFull, relPath, path.join(targetDir, desiredName));
      if (pending && pending.stagingDir && fs.existsSync(pending.stagingDir)) {
        try {
          const resumedTo = await resumePendingStageAsync(pending.stagingDir, moveOpts);
          delete vault.files[relPath];
          this.save();
          this.removePendingMoveRecovery(pending.opId || pending.stagingDir);
          return { ok: true, restoredTo: resumedTo, resumedFromStaging: true };
        } catch (rErr) {
          return {
            ok: false,
            ...formatMoveErrorItem({ relPath, sourceDir: currentFull, targetDir: pending.targetDir || path.join(targetDir, desiredName), stagingDir: pending.stagingDir }, rErr),
          };
        }
      }
      return { ok: false, error: '文件不存在' };
    }

    if (meta?.systemIconKey && SYSTEM_DESKTOP_ICONS[meta.systemIconKey]) {
      const def = SYSTEM_DESKTOP_ICONS[meta.systemIconKey];
      try { fs.unlinkSync(currentFull); } catch {}
      delete vault.files[relPath];
      this.save();
      return { ok: true, restoredSystemIconGuid: def.guid, restoredName: def.name };
    }
    let attemptedDest = path.join(targetDir, desiredName);
    try {
      fs.mkdirSync(targetDir, { recursive: true });
      attemptedDest = getUniquePath(targetDir, desiredName);
      await safeMoveAsync(currentFull, attemptedDest, {
        yieldEveryMs: 12,
        onStageInit: ({ stageDir }) => this.recordPendingMoveRecovery({
          kind: 'restore', name: desiredName, relPath, sourceDir: currentFull, targetDir: attemptedDest, stagingDir: stageDir, phase: 'copy',
        }),
        ...moveOpts,
      });
      delete vault.files[relPath];
      this.save();
      this.removePendingMoveRecovery(getStagingDirForPair(currentFull, attemptedDest));
      return { ok: true, restoredTo: attemptedDest };
    } catch (err) {
      const isCrossVolSourceOrPartialErr = !!(
        err?.isCrossVolumeMoveError && (
          err.partial ||
          err.hadPartialCleanup ||
          err.stage === 'source-cleanup' ||
          err.stage === 'rollback' ||
          err.stage === 'commit' ||
          err.stage === 'post-commit-verify' ||
          err.stage === 'verify' ||
          err.sourceIntact === false ||
          err.stagingDir ||
          err.quarantineDir ||
          (Array.isArray(err.onlyInStaging) && err.onlyInStaging.length > 0) ||
          (Array.isArray(err.restoreFailed) && err.restoreFailed.length > 0) ||
          (Array.isArray(err.conflicts) && err.conflicts.length > 0)
        )
      );
      const canFallbackToDesktop =
        !isSamePath(targetDir, this.desktopDir) &&
        !isCrossVolSourceOrPartialErr &&
        !err?.partial &&
        err?.sourceIntact !== false &&
        fs.existsSync(currentFull);

      if (canFallbackToDesktop) {
        try {
          fs.mkdirSync(this.desktopDir, { recursive: true });
          const fallbackDest = getUniquePath(this.desktopDir, desiredName);
          await safeMoveAsync(currentFull, fallbackDest, {
            yieldEveryMs: 12,
            onStageInit: ({ stageDir }) => this.recordPendingMoveRecovery({
              kind: 'restore', originOp: 'restore', name: desiredName, relPath, sourceDir: currentFull, targetDir: fallbackDest, stagingDir: stageDir, phase: 'copy',
            }),
            ...moveOpts,
          });
          delete vault.files[relPath];
          this.save();
          this.removePendingMoveRecovery(getStagingDirForPair(currentFull, fallbackDest));
          return { ok: true, restoredTo: fallbackDest, usedDesktopFallback: true };
        } catch (err2) {
          return {
            ok: false,
            ...formatMoveErrorItem({ relPath, sourceDir: currentFull, targetDir: attemptedDest }, err2),
          };
        }
      }
      const outErr = formatMoveErrorItem({ relPath, sourceDir: currentFull, targetDir: attemptedDest }, err);
      if (outErr.partial || outErr.stagingDir || outErr.quarantineDir) {
        const errorState = outErr.errorCode === 'QUARANTINE_CLEANUP_BLOCKED'
          ? 'quarantine-blocked'
          : (outErr.errorCode === 'SRC_MODIFIED_DURING_MOVE' && outErr.quarantineDir && (!outErr.stagingDir || outErr.stage === 'commit') ? 'quarantine-conflict' : null);
        try {
          this.recordPendingMoveRecovery({
            kind: 'restore',
            originOp: 'restore',
            errorState,
            name: desiredName,
            relPath,
            sourceDir: currentFull,
            targetDir: attemptedDest,
            stagingDir: outErr.stagingDir || null,
            quarantineDir: outErr.quarantineDir || null,
            onlyInStaging: outErr.onlyInStaging,
            remainingInSource: outErr.remainingInSource,
            errorCode: outErr.errorCode,
            error: outErr.error,
          });
        } catch (recErr) {
          console.error('[DeskTagStorage] recordPendingMoveRecovery failed:', recErr);
        }
      } else {
        this.removePendingMoveRecovery(getStagingDirForPair(currentFull, attemptedDest));
      }
      return { ok: false, ...outErr };
    }
  }

  async organizeDesktopFilesAsync({ filePaths = [], mode = 'auto', targetTagId = 'tag_red' } = {}) {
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
      if (isFromPublic) {
        const copyRes = await this.ingestExternalFilesAsync([fullPath], chosenTag, 'copy', { replaceExistingShortcut: true });
        if (copyRes.added?.length) {
          const addedRel = copyRes.added[0].relPath;
          const vaultFullPath = copyRes.added[0].fullPath;
          if (addedRel && vault.files[addedRel]) {
            vault.files[addedRel].originPath = fullPath;
          }
          movedCount += copyRes.added.length;
          pendingAdminRemovals.push({
            fullPath,
            name: path.basename(fullPath),
            vaultRelPath: addedRel,
            vaultFullPath,
            digest: computePathDigestSummary(vaultFullPath),
          });
          continue;
        }
        if (copyRes.errors?.length) errors.push(...copyRes.errors);
        continue;
      }

      const res = await this.ingestExternalFilesAsync([fullPath], chosenTag, 'move', { replaceExistingShortcut: true });
      if (res.added?.length) {
        movedCount += res.added.length;
        continue;
      }
      if (res.errors?.length) errors.push(...res.errors);
    }

    if (pendingAdminRemovals.length) this.save();
    return {
      ok: errors.length === 0,
      partial: (movedCount > 0 && errors.length > 0) || errors.some(e => e.partial),
      movedCount,
      errors,
      pendingAdminRemovals,
    };
  }

  /**
   * Item E: Pre-UAC verification — re-hash both Public Desktop original and vault copy before
   * authorizing removal to Recycle Bin. Missing, changed, or outside-boundary items are reported
   * explicitly and NEVER silently dropped or miscounted as removed!
   */
  verifyPublicDesktopCopiedItems(rawItems) {
    const publicDesktop = this.getPublicDesktopDir();
    const verified = [];
    const missingPaths = [];
    const skippedChanged = [];
    const seen = new Set();

    for (const raw of (rawItems || [])) {
      const item = typeof raw === 'string' ? { fullPath: raw, name: path.basename(raw) } : raw;
      if (!item || !item.fullPath) continue;
      const absPub = path.resolve(item.fullPath);
      const key = normalizeDirKey(absPub);
      if (seen.has(key)) continue;
      seen.add(key);

      if (!publicDesktop || !isSubPath(publicDesktop, absPub)) {
        skippedChanged.push({ ...item, fullPath: absPub, reason: 'outside-public-desktop' });
        continue;
      }
      if (!fs.existsSync(absPub)) {
        missingPaths.push({ ...item, fullPath: absPub, reason: 'already-missing' });
        continue;
      }

      let vaultFull = item.vaultFullPath;
      if (!vaultFull && item.vaultRelPath) {
        vaultFull = path.join(this.data.settings.storageDir, ...String(item.vaultRelPath).split('/'));
      }
      if (!vaultFull || !fs.existsSync(vaultFull)) {
        skippedChanged.push({ ...item, fullPath: absPub, reason: 'vault-copy-missing' });
        continue;
      }

      const pubStat = fs.lstatSync(absPub);
      if (pubStat.isSymbolicLink()) {
        skippedChanged.push({ ...item, fullPath: absPub, reason: 'reparse-point-skipped' });
        continue;
      }
      const pubDigest = computePathDigestSummary(absPub);
      const vaultDigest = computePathDigestSummary(vaultFull);
      if (pubDigest === 'REPARSE_SKIPPED' || vaultDigest === 'REPARSE_SKIPPED') {
        skippedChanged.push({ ...item, fullPath: absPub, reason: 'reparse-point-skipped' });
        continue;
      }
      if (!pubDigest || !vaultDigest || pubDigest !== vaultDigest) {
        skippedChanged.push({ ...item, fullPath: absPub, reason: 'content-changed-after-copy', pubDigest, vaultDigest });
        continue;
      }
      if (item.digest && pubDigest !== item.digest) {
        skippedChanged.push({ ...item, fullPath: absPub, reason: 'digest-drifted', expectedDigest: item.digest, pubDigest });
        continue;
      }
      verified.push({
        ...item,
        fullPath: absPub,
        vaultFullPath: vaultFull,
        digest: pubDigest,
        isDir: pubStat.isDirectory() && !pubStat.isSymbolicLink(),
        isSymlink: pubStat.isSymbolicLink(),
      });
    }

    return { verified, missingPaths, skippedChanged };
  }

  // ===========================================================================
  // Persistent Cross-Volume Move Recovery Index (Items C, D, F — survives offline & 51+ tasks!)
  // ===========================================================================
  _recoveryIndexPath() {
    return path.join(this.userDataDir, 'move-recovery-index.json');
  }

  _loadRecoveryIndex(opts = {}) {
    const strict = !!(opts && opts.strict);
    const p = this._recoveryIndexPath();
    let rawText;
    try {
      rawText = fs.readFileSync(p, 'utf8');
    } catch (readErr) {
      if (readErr && readErr.code === 'ENOENT') {
        return [];
      }
      if (strict) {
        const err = new Error(`无法读取恢复索引文件（${readErr?.code || 'READ_FAILED'}）：${readErr?.message || readErr}`);
        err.code = readErr?.code || 'RECOVERY_INDEX_READ_FAILED';
        err.cause = readErr;
        throw err;
      }
      return [];
    }
    try {
      const arr = JSON.parse(rawText);
      if (!Array.isArray(arr)) {
        const err = new Error('恢复索引文件格式无效（非数组），已拒绝覆盖旧记录');
        err.code = 'RECOVERY_INDEX_CORRUPT';
        throw err;
      }
      return arr;
    } catch (parseErr) {
      if (strict) {
        const err = new Error(`恢复索引文件已损坏，已拒绝覆盖旧记录：${parseErr?.message || parseErr}`);
        err.code = parseErr?.code || 'RECOVERY_INDEX_CORRUPT';
        err.cause = parseErr;
        throw err;
      }
      return [];
    }
  }

  _saveRecoveryIndex(list, opts = {}) {
    const strict = !!(opts && opts.strict);
    const p = this._recoveryIndexPath();
    const tmp = `${p}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
      fs.renameSync(tmp, p);
      return true;
    } catch (err) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
      console.error('[DeskTagStorage] saveRecoveryIndex failed:', err);
      if (strict) {
        const wErr = new Error(`无法原子保存恢复索引文件（${err?.code || 'WRITE_FAILED'}）：${err?.message || err}`);
        wErr.code = err?.code || 'RECOVERY_INDEX_WRITE_FAILED';
        wErr.cause = err;
        throw wErr;
      }
      return false;
    }
  }

  recordPendingMoveRecovery(entry) {
    // Item 3: Accept stagingDir, quarantineDir, newStagingPath, or oldBackupPath (supports quarantine-only records!)
    // Also allow updating an existing record by opId or a committed record with sourceDir/targetDir even after staging paths are cleared.
    const anchor = entry && (entry.stagingDir || entry.quarantineDir || entry.newStagingPath || entry.oldBackupPath);
    const hasOpId = !!(entry && typeof entry.opId === 'string' && entry.opId.trim());
    const hasCommittedPaths = !!(entry && entry.committed && (entry.sourceDir || entry.targetDir));
    if (!entry || (!anchor && !hasOpId && !hasCommittedPaths)) return null;
    const list = this._loadRecoveryIndex({ strict: true });
    let existingIdx = hasOpId ? list.findIndex(r => r && r.opId === entry.opId) : -1;
    if (existingIdx < 0 && anchor) {
      const anchorKey = normalizeDirKey(anchor);
      existingIdx = list.findIndex(r => {
        if (!r) return false;
        const ra = r.stagingDir || r.quarantineDir || r.newStagingPath || r.oldBackupPath;
        return !!(ra && normalizeDirKey(ra) === anchorKey);
      });
    }
    if (existingIdx < 0 && !anchor && !hasCommittedPaths) return null;
    const opId = existingIdx >= 0
      ? list[existingIdx].opId
      : (hasOpId ? entry.opId : `mr_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`);
    const rec = {
      ...(existingIdx >= 0 ? list[existingIdx] : {}),
      ...entry,
      stagingDir: entry.stagingDir !== undefined ? entry.stagingDir : (existingIdx >= 0 ? list[existingIdx].stagingDir : null),
      quarantineDir: entry.quarantineDir !== undefined ? entry.quarantineDir : (existingIdx >= 0 ? list[existingIdx].quarantineDir : null),
      opId,
      status: entry.status || 'pending',
      dismissed: false,
      updatedAt: Date.now(),
      createdAt: existingIdx >= 0 ? list[existingIdx].createdAt : Date.now(),
    };
    if (existingIdx >= 0) list[existingIdx] = rec;
    else list.unshift(rec);
    // Item C: NEVER truncate unresolved pending tasks (preserve 51+ tasks intact!).
    const unresolved = list.filter(r => r && !r.dismissed && r.status !== 'completed');
    const dismissed = list.filter(r => r && (r.dismissed || r.status === 'completed')).slice(0, 100);
    this._saveRecoveryIndex([...unresolved, ...dismissed], { strict: true });
    return rec;
  }

  removePendingMoveRecovery(opIdOrAnchor) {
    if (!opIdOrAnchor) return;
    const key = normalizeDirKey(opIdOrAnchor);
    try {
      const list = this._loadRecoveryIndex({ strict: true });
      const next = list.filter(r => {
        if (!r) return false;
        if (r.opId === opIdOrAnchor) return false;
        if (r.stagingDir && normalizeDirKey(r.stagingDir) === key) return false;
        if (r.quarantineDir && normalizeDirKey(r.quarantineDir) === key) return false;
        return true;
      });
      if (next.length !== list.length) this._saveRecoveryIndex(next, { strict: true });
    } catch (err) {
      console.error('[DeskTagStorage] removePendingMoveRecovery skipped due to index error:', err);
    }
  }

  dismissPendingMoveRecovery(opId) {
    try {
      const list = this._loadRecoveryIndex({ strict: true });
      let changed = false;
      for (const r of list) {
        if (r && r.opId === opId) {
          r.dismissed = true;
          r.status = 'dismissed';
          r.updatedAt = Date.now();
          changed = true;
        }
      }
      if (changed) this._saveRecoveryIndex(list, { strict: true });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err), errorCode: err?.code || 'RECOVERY_INDEX_WRITE_FAILED' };
    }
  }

  _discoverOrphanedStagingRecords(fsImpl, existingList, extraScanDirs = []) {
    const knownStages = new Set(
      (existingList || [])
        .map(r => r && r.stagingDir ? normalizeDirKey(r.stagingDir) : null)
        .filter(Boolean)
    );
    const scanRoots = new Set();
    const addRoot = d => { if (d && typeof d === 'string') scanRoots.add(path.resolve(d)); };
    addRoot(this.data.settings?.storageDir);
    addRoot(this.desktopDir);
    if (this.data.settings?.organizeBySubfolders && this.data.settings?.storageDir) {
      for (const tag of (this.data.tags || [])) {
        addRoot(path.join(this.data.settings.storageDir, sanitizeFolderName(tag.name)));
      }
    }
    const vault = this._getVault();
    for (const meta of Object.values(vault.files || {})) {
      if (meta && meta.originPath) addRoot(path.dirname(meta.originPath));
    }
    for (const lf of (this.data.linkedFolders || [])) {
      if (lf && lf.dirPath) addRoot(lf.dirPath);
    }
    for (const d of (extraScanDirs || [])) addRoot(d);

    const discovered = [];
    for (const dir of scanRoots) {
      try {
        if (!fsImpl.existsSync(dir)) continue;
        const entries = fsImpl.readdirSync(dir);
        for (const name of entries) {
          if (!name || !name.startsWith(STAGE_PREFIX)) continue;
          const stgFull = path.join(dir, name);
          const key = normalizeDirKey(stgFull);
          if (knownStages.has(key)) continue;
          const meta = readStageMeta(fsImpl, stgFull);
          if (!meta || !meta.sourceDir || !meta.targetDir) continue;
          knownStages.add(key);
          const opId = `mr_disc_${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
          const isShortcut = meta.kind === 'shortcut-replace';
          discovered.push({
            opId,
            kind: isShortcut ? 'shortcut-replace' : 'discovered',
            originOp: isShortcut ? 'shortcut-replace' : 'discovered',
            errorState: meta.phase === 'quarantine-pending' ? 'quarantine-conflict' : null,
            name: path.basename(meta.targetDir || meta.sourceDir),
            sourceDir: meta.sourceDir,
            targetDir: meta.targetDir,
            stagingDir: stgFull,
            newStagingPath: meta.newStagingPath || null,
            oldBackupPath: meta.oldBackupPath || null,
            expectedOldSha256: meta.expectedOldSha256 || null,
            expectedNewSha256: meta.expectedNewSha256 || null,
            quarantineDir: meta.quarantineDir || null,
            phase: meta.phase || 'partial',
            status: 'pending',
            dismissed: false,
            autoDiscovered: true,
            createdAt: meta.startedAt || Date.now(),
            updatedAt: meta.updatedAt || Date.now(),
          });
        }
      } catch {}
    }
    return discovered;
  }

  _findPendingRecoveryForSource(sourceFull, relPath, expectedTarget) {
    const list = this._loadRecoveryIndex();
    const srcKey = normalizeDirKey(sourceFull);
    for (const r of list) {
      if (!r || !r.stagingDir) continue;
      if ((r.sourceDir && normalizeDirKey(r.sourceDir) === srcKey) || (relPath && r.relPath === relPath)) {
        if (fs.existsSync(r.stagingDir)) return r;
      }
    }
    if (expectedTarget) {
      const stageDir = getStagingDirForPair(sourceFull, expectedTarget);
      if (fs.existsSync(stageDir) && readStageMeta(fs, stageDir)) {
        return { opId: null, sourceDir: sourceFull, targetDir: expectedTarget, stagingDir: stageDir };
      }
    }
    return null;
  }

  listPendingMoveRecoveries(opts = {}) {
    const fsImpl = opts.fs || fs;
    const savedList = this._loadRecoveryIndex();
    const discovered = this._discoverOrphanedStagingRecords(fsImpl, savedList, opts.extraScanDirs);
    const list = [...savedList, ...discovered];
    const active = [];

    // Item C + Items 3/4/5: NEVER auto-prune offline records; verify digests & reachability of ALL 4 locations!
    for (const r of list) {
      if (!r || r.dismissed || r.status === 'completed') continue;
      const sourceExists = !!(r.sourceDir && fsImpl.existsSync(r.sourceDir));
      const targetExists = !!(r.targetDir && fsImpl.existsSync(r.targetDir));

      if (r.kind === 'shortcut-replace' || r.originOp === 'shortcut-replace') {
        const oldBackupExists = !!(r.oldBackupPath && fsImpl.existsSync(r.oldBackupPath));
        const newStagingExists = !!(r.newStagingPath && fsImpl.existsSync(r.newStagingPath));
        const stagingExists = oldBackupExists || newStagingExists;
        // Strictly require valid 64-hex SHA-256 digests; missing/invalid digest is NEVER verified!
        let oldBackupVerified = false;
        let newStagingVerified = false;
        const hasValidOldDigest = isValidSha256Hex(r.expectedOldSha256);
        const hasValidNewDigest = isValidSha256Hex(r.expectedNewSha256);
        const corruptedInStaging = [];
        if (oldBackupExists) {
          if (hasValidOldDigest) {
            try {
              const h = computeFileSha256Sync(r.oldBackupPath, fsImpl);
              oldBackupVerified = h.sha256 === r.expectedOldSha256;
              if (!oldBackupVerified) corruptedInStaging.push({ rel: path.basename(r.oldBackupPath), expectedSha256: r.expectedOldSha256, actualSha256: h.sha256 });
            } catch { oldBackupVerified = false; }
          } else {
            oldBackupVerified = false;
          }
        }
        if (newStagingExists) {
          if (hasValidNewDigest) {
            try {
              const h = computeFileSha256Sync(r.newStagingPath, fsImpl);
              newStagingVerified = h.sha256 === r.expectedNewSha256;
              if (!newStagingVerified) corruptedInStaging.push({ rel: path.basename(r.newStagingPath), expectedSha256: r.expectedNewSha256, actualSha256: h.sha256 });
            } catch { newStagingVerified = false; }
          } else {
            newStagingVerified = false;
          }
        }
        const isCleanupPending = !!r.committed;
        const verifiedComplete = !isCleanupPending && stagingExists && (!oldBackupExists || oldBackupVerified) && (!newStagingExists || newStagingVerified);
        const canCommitDirectly = !isCleanupPending && !targetExists && newStagingExists && newStagingVerified;
        const canRestoreOld = !isCleanupPending && !targetExists && oldBackupExists && oldBackupVerified;
        const hasCorrupted = corruptedInStaging.length > 0;
        const statusState = isCleanupPending
          ? 'cleanup-pending'
          : !stagingExists
            ? 'offline'
            : targetExists
              ? 'target-occupied'
              : hasCorrupted
                ? 'corrupted'
                : !verifiedComplete
                  ? 'unverified'
                  : 'shortcut-ready';
        active.push({
          ...r,
          sourceExists,
          targetExists,
          stagingExists,
          oldBackupExists,
          newStagingExists,
          oldBackupVerified,
          newStagingVerified,
          reachability: isCleanupPending ? ((sourceExists || targetExists || stagingExists) ? 'online' : 'offline') : (stagingExists ? 'online' : 'offline'),
          quarantineReachability: 'none',
          verifiedComplete,
          canCommitDirectly,
          canRestoreOld,
          statusState,
          payloadDir: null,
          phase: isCleanupPending ? 'cleanup-pending' : (stagingExists ? 'shortcut-replace-pending' : 'offline'),
          verifiedInStaging: newStagingExists && newStagingVerified ? [r.name || path.basename(r.targetDir || '')] : [],
          onlyInStaging: !sourceExists && newStagingExists && newStagingVerified ? [r.name || path.basename(r.targetDir || '')] : [],
          missingInStaging: [],
          corruptedInStaging,
        });
        continue;
      }

      const stagingExists = !!(r.stagingDir && fsImpl.existsSync(r.stagingDir));
      const meta = stagingExists ? readStageMeta(fsImpl, r.stagingDir) : null;
      const qDir = meta?.quarantineDir || r.quarantineDir || null;
      const qFiles = Array.isArray(meta?.quarantinedFiles) ? meta.quarantinedFiles : [];
      const quarantineExpected = !!(qDir && (qFiles.length > 0 || r.quarantineDir));
      const quarantineExists = !!(qDir && fsImpl.existsSync(qDir));
      const quarantineReachability = !quarantineExpected ? 'none' : (quarantineExists ? 'online' : 'offline');

      // Quarantine-only record (target committed, staging cleaned, only quarantineDir remains!)
      if (!r.stagingDir && qDir) {
        const isBlocked = r.kind === 'quarantine-blocked' || r.errorCode === 'QUARANTINE_CLEANUP_BLOCKED';
        active.push({
          ...r,
          sourceExists,
          targetExists,
          stagingExists: false,
          quarantineDir: qDir,
          quarantineExists,
          reachability: quarantineExists ? 'online' : 'offline',
          quarantineReachability,
          verifiedComplete: false,
          canCommitDirectly: false,
          statusState: !quarantineExists ? 'quarantine-offline' : (isBlocked ? 'quarantine-blocked' : 'quarantine-conflict'),
          payloadDir: null,
          phase: 'quarantine-pending',
          verifiedInStaging: [],
          onlyInStaging: [],
          missingInStaging: [],
          corruptedInStaging: [],
        });
        continue;
      }

      if (!stagingExists) {
        active.push({
          ...r,
          sourceExists,
          targetExists,
          stagingExists: false,
          quarantineDir: qDir,
          quarantineExists,
          reachability: 'offline',
          quarantineReachability,
          verifiedComplete: false,
          canCommitDirectly: false,
          statusState: 'offline',
          payloadDir: r.stagingDir ? getPayloadDir(r.stagingDir) : null,
          phase: 'offline',
          verifiedInStaging: [],
          onlyInStaging: [],
          missingInStaging: [],
          corruptedInStaging: [],
        });
        continue;
      }

      const phase = meta?.phase || r.phase || 'partial';
      if (phase === 'quarantine-pending') {
        const isBlocked = r.kind === 'quarantine-blocked' || r.errorCode === 'QUARANTINE_CLEANUP_BLOCKED' || (Array.isArray(meta?.failedEntries) && meta.failedEntries.length > 0 && !(Array.isArray(meta?.conflicts) && meta.conflicts.length > 0));
        active.push({
          ...r,
          sourceExists,
          targetExists,
          stagingExists: true,
          quarantineDir: qDir,
          quarantineExists,
          reachability: quarantineExists ? 'online' : 'offline',
          quarantineReachability,
          verifiedComplete: false,
          canCommitDirectly: false,
          statusState: !quarantineExists ? 'quarantine-offline' : (isBlocked ? 'quarantine-blocked' : 'quarantine-conflict'),
          payloadDir: getPayloadDir(r.stagingDir),
          phase,
          verifiedInStaging: [],
          onlyInStaging: [],
          missingInStaging: [],
          corruptedInStaging: [],
        });
        continue;
      }

      const check = verifyStagingCompletenessSync(r.stagingDir, fsImpl);
      const verifiedComplete = !!(check.ok || check.complete);
      const verifiedInStaging = Array.isArray(check.presentVerified) ? check.presentVerified : [];
      // Item 5: onlyInStaging strictly lists files absent from BOTH sourceDir AND quarantineDir!
      const qRelPresent = new Set(
        qFiles.filter(q => q && q.qPath && fsImpl.existsSync(q.qPath)).map(q => q.rel)
      );
      const onlyInStaging = quarantineReachability === 'offline'
        ? []
        : verifiedInStaging.filter(rel => {
            if (qRelPresent.has(rel)) return false;
            if (sourceExists && r.sourceDir) {
              const srcItem = meta?.kind === 'file' ? r.sourceDir : path.join(r.sourceDir, ...rel.split('/'));
              if (fsImpl.existsSync(srcItem)) return false;
            }
            return true;
          });

      // Item 5 + Item 3: NEVER claim canCommitDirectly when targetExists OR quarantineReachability==='offline' OR post-commit-mismatch!
      const canCommitDirectly =
        !sourceExists &&
        !targetExists &&
        verifiedComplete &&
        quarantineReachability !== 'offline' &&
        phase !== 'post-commit-mismatch';

      const hasCorruptedOrMissing = (Array.isArray(check.corrupted) && check.corrupted.length > 0) || (Array.isArray(check.missing) && check.missing.length > 0);
      let statusState = 'partial';
      if (quarantineReachability === 'offline') statusState = 'quarantine-offline';
      else if (phase === 'post-commit-mismatch' || hasCorruptedOrMissing) statusState = 'corrupted';
      else if (targetExists) statusState = 'target-occupied';
      else if (!verifiedComplete) statusState = 'unverified';
      else if (canCommitDirectly) statusState = 'ready-commit';

      active.push({
        ...r,
        sourceExists,
        targetExists,
        stagingExists: true,
        quarantineDir: qDir,
        quarantineExists,
        reachability: 'online',
        quarantineReachability,
        verifiedComplete,
        canCommitDirectly,
        statusState,
        payloadDir: getPayloadDir(r.stagingDir),
        phase,
        verifiedInStaging,
        onlyInStaging,
        missingInStaging: Array.isArray(check.missing) ? check.missing : [],
        corruptedInStaging: Array.isArray(check.corrupted) ? check.corrupted : [],
      });
    }
    return active;
  }

  async retryPendingMoveRecoveryAsync(opId, opts = {}) {
    const fsImpl = opts.fs || fs;
    const mode = opts.mode || 'commit-new';
    const savedList = this._loadRecoveryIndex();
    let rec = savedList.find(r => r && r.opId === opId);
    if (!rec) {
      const discovered = this._discoverOrphanedStagingRecords(fsImpl, savedList, opts.extraScanDirs);
      rec = discovered.find(r => r && r.opId === opId);
    }
    if (!rec) {
      return { ok: false, errorCode: 'RECOVERY_NOT_FOUND' };
    }

    if (rec.kind === 'shortcut-replace' || rec.originOp === 'shortcut-replace') {
      if (rec.committed) {
        return {
          ok: false,
          partial: true,
          committed: true,
          statusState: 'cleanup-pending',
          errorCode: rec.errorCode || 'SRC_MODIFIED_DURING_MOVE',
          error: rec.error || '快捷方式已恢复至目标，但仍有源路径或旧备份未安全清理，已保留恢复记录供核对',
          opId,
          sourceDir: rec.sourceDir,
          targetDir: rec.targetDir,
          oldBackupPath: rec.oldBackupPath || null,
          newStagingPath: rec.newStagingPath || null,
          sourcePreserved: !!rec.sourcePreserved,
          oldBackupPreserved: !!rec.oldBackupPreserved,
        };
      }
      const needPath = mode === 'restore-old' ? rec.oldBackupPath : (rec.newStagingPath || rec.stagingDir);
      if (!needPath || !fsImpl.existsSync(needPath)) {
        return {
          ok: false,
          unreachable: true,
          errorCode: 'RECOVERY_VOLUME_OFFLINE',
          opId,
          sourceDir: rec.sourceDir,
          targetDir: rec.targetDir,
          oldBackupPath: rec.oldBackupPath,
          newStagingPath: rec.newStagingPath,
        };
      }
      try {
        const res = recoverShortcutReplaceSync(rec, { mode, fs: fsImpl });
        if (mode === 'commit-new' && res && res.dest && isSubPath(this.data.settings.storageDir, res.dest)) {
          const vault = this._getVault();
          const relKey = this._relKey(res.dest);
          vault.files[relKey] = {
            ...(vault.files[relKey] || {}),
            tagId: rec.tagId || vault.files[relKey]?.tagId || null,
            addedAt: vault.files[relKey]?.addedAt || Date.now(),
            originPath: rec.sourceDir || null,
          };
          if (!vault.files[relKey].tagId) delete vault.files[relKey].tagId;
          this.save();
        }
        if (res && res.ok && !res.partial) {
          this.removePendingMoveRecovery(opId);
          return { ok: true, committedPath: res.dest, mode: res.mode, rec };
        }
        this.recordPendingMoveRecovery({
          ...rec,
          committed: !!(res && res.dest),
          errorCode: res?.code || 'SHORTCUT_CLEANUP_INCOMPLETE',
          error: res?.error || '快捷方式恢复未完全完成，已保留恢复记录供核对',
        });
        return { ok: false, partial: true, opId, committedPath: res?.dest || null, mode: res?.mode || mode, rec };
      } catch (err) {
        if (mode === 'commit-new' && err?.committed && rec.targetDir && isSubPath(this.data.settings.storageDir, rec.targetDir) && fsImpl.existsSync(rec.targetDir)) {
          const vault = this._getVault();
          const relKey = this._relKey(rec.targetDir);
          vault.files[relKey] = {
            ...(vault.files[relKey] || {}),
            tagId: rec.tagId || vault.files[relKey]?.tagId || null,
            addedAt: vault.files[relKey]?.addedAt || Date.now(),
            originPath: rec.sourceDir || null,
          };
          if (!vault.files[relKey].tagId) delete vault.files[relKey].tagId;
          this.save();
        }
        const outErr = formatMoveErrorItem({ opId, sourceDir: rec.sourceDir, targetDir: rec.targetDir, stagingDir: rec.stagingDir }, err);
        try {
          this.recordPendingMoveRecovery({
            ...rec,
            oldBackupPath: err?.oldBackupPath !== undefined ? err.oldBackupPath : (rec.oldBackupPath && fsImpl.existsSync(rec.oldBackupPath) ? rec.oldBackupPath : null),
            newStagingPath: err?.newStagingPath !== undefined ? err.newStagingPath : (rec.newStagingPath && fsImpl.existsSync(rec.newStagingPath) ? rec.newStagingPath : null),
            committed: !!(err?.committed || rec.committed),
            sourcePreserved: !!(err?.sourcePreserved || rec.sourcePreserved),
            oldBackupPreserved: !!(err?.oldBackupPreserved || rec.oldBackupPreserved),
            errorCode: outErr.errorCode,
            error: outErr.error,
          });
        } catch (recErr) {
          console.error('[DeskTagStorage] recordPendingMoveRecovery failed:', recErr);
        }
        return {
          ok: false,
          committed: !!err?.committed,
          sourcePreserved: !!err?.sourcePreserved,
          oldBackupPreserved: !!err?.oldBackupPreserved,
          ...outErr,
        };
      }
    }

    // Quarantine-only record without stagingDir: surface accurate conflict/blocked code without deleting!
    if (!rec.stagingDir && rec.quarantineDir) {
      if (!fsImpl.existsSync(rec.quarantineDir)) {
        return { ok: false, unreachable: true, errorCode: 'QUARANTINE_VOLUME_OFFLINE', opId, quarantineDir: rec.quarantineDir };
      }
      const isBlocked = rec.kind === 'quarantine-blocked' || rec.errorCode === 'QUARANTINE_CLEANUP_BLOCKED';
      return {
        ok: false,
        errorCode: isBlocked ? 'QUARANTINE_CLEANUP_BLOCKED' : 'SRC_MODIFIED_DURING_MOVE',
        opId,
        quarantineDir: rec.quarantineDir,
        sourceDir: rec.sourceDir,
        targetDir: rec.targetDir,
      };
    }

    if (!rec.stagingDir || !fsImpl.existsSync(rec.stagingDir)) {
      return {
        ok: false,
        unreachable: true,
        errorCode: 'RECOVERY_VOLUME_OFFLINE',
        opId,
        sourceDir: rec.sourceDir,
        targetDir: rec.targetDir,
        stagingDir: rec.stagingDir,
      };
    }

    try {
      const committedPath = await resumePendingStageAsync(rec.stagingDir, { yieldEveryMs: 12, fs: fsImpl });
      const vault = this._getVault();
      const op = rec.originOp || rec.kind;
      if (op === 'restore' && rec.relPath && vault.files[rec.relPath]) {
        delete vault.files[rec.relPath];
        this.save();
      } else if (op === 'ingest' && committedPath && isSubPath(this.data.settings.storageDir, committedPath)) {
        const relKey = this._relKey(committedPath);
        vault.files[relKey] = {
          ...(vault.files[relKey] || {}),
          tagId: rec.tagId || vault.files[relKey]?.tagId || null,
          addedAt: Date.now(),
          originPath: rec.sourceDir || null,
        };
        if (!vault.files[relKey].tagId) delete vault.files[relKey].tagId;
        this.save();
      } else if (op === 'migrate' && rec.oldDir && rec.newDir && rec.name) {
        const oldKey = normalizeDirKey(rec.oldDir);
        const newKey = normalizeDirKey(rec.newDir);
        const oldFiles = this.data.vaults[oldKey]?.files || {};
        const newFiles = (this.data.vaults[newKey] = this.data.vaults[newKey] || { files: {} }).files;
        const finalName = path.basename(committedPath);
        if (oldFiles[rec.name]) { newFiles[finalName] = oldFiles[rec.name]; delete oldFiles[rec.name]; }
        const oldPrefix = rec.name + '/';
        const newPrefix = finalName + '/';
        for (const [k, v] of Object.entries(oldFiles)) {
          if (k.startsWith(oldPrefix)) { newFiles[newPrefix + k.slice(oldPrefix.length)] = v; delete oldFiles[k]; }
        }
        this.save();
      }
      this.removePendingMoveRecovery(opId);
      if (rec.stagingDir) this.removePendingMoveRecovery(rec.stagingDir);
      return { ok: true, committedPath, rec };
    } catch (err) {
      const outErr = formatMoveErrorItem({ opId, sourceDir: rec.sourceDir, targetDir: rec.targetDir, stagingDir: rec.stagingDir }, err);
      try {
        this.recordPendingMoveRecovery({
          ...rec,
          onlyInStaging: outErr.onlyInStaging,
          remainingInSource: outErr.remainingInSource,
          quarantineDir: outErr.quarantineDir || rec.quarantineDir || null,
          errorCode: outErr.errorCode,
          error: outErr.error,
        });
      } catch (recErr) {
        console.error('[DeskTagStorage] recordPendingMoveRecovery failed:', recErr);
      }
      return { ok: false, ...outErr };
    }
  }
}

/**
 * Item E: Build elevated PowerShell 5.1 script that re-verifies boundary, existence, object type,
 * and SHA-256 digest (both expectedDigest and live vault copy) IMMEDIATELY BEFORE sending any
 * Public Desktop original to Recycle Bin — closing the UAC-wait TOCTOU window!
 */
function buildPublicDesktopCleanupPs1({ publicDesktopDir, manifestJsonPath, resultJsonPath }) {
  const esc = s => String(s || '').replace(/'/g, "''");
  return [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    `$pubRoot = [IO.Path]::GetFullPath('${esc(publicDesktopDir)}').TrimEnd('\\') + '\\'`,
    `$manifestPath = '${esc(manifestJsonPath)}'`,
    `$resultPath = '${esc(resultJsonPath)}'`,
    'function Get-Sha256Hex([string]$filePath) {',
    '  $sha = [System.Security.Cryptography.SHA256]::Create()',
    '  $fs = [System.IO.File]::OpenRead($filePath)',
    '  try {',
    '    $bytes = $sha.ComputeHash($fs)',
    '    return ([System.BitConverter]::ToString($bytes).Replace("-", "").ToLowerInvariant())',
    '  } finally {',
    '    $fs.Dispose()',
    '    $sha.Dispose()',
    '  }',
    '}',
    'function Get-PathDigest([string]$target) {',
    '  if (-not (Test-Path -LiteralPath $target)) { return $null }',
    '  $it = Get-Item -LiteralPath $target -Force',
    '  if (($it.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {',
    '    return "REPARSE_SKIPPED"',
    '  }',
    '  if (-not $it.PSIsContainer) {',
    '    $h = Get-Sha256Hex $target',
    '    return ("FILE:{0}:{1}" -f $it.Length, $h)',
    '  }',
    '  $lines = New-Object System.Collections.ArrayList',
    '  function Walk-Dir([string]$cur, [string]$rel) {',
    '    $children = @(Get-ChildItem -LiteralPath $cur -Force)',
    '    if ($children.Count -eq 0) { return }',
    '    [string[]]$names = @($children | ForEach-Object { [string]$_.Name })',
    '    if ($names.Length -gt 1) { [Array]::Sort($names, [System.StringComparer]::Ordinal) }',
    '    foreach ($nm in $names) {',
    '      $full = [IO.Path]::Combine($cur, $nm)',
    '      $r = if ($rel) { "$rel/$nm" } else { $nm }',
    '      $ci = Get-Item -LiteralPath $full -Force',
    '      if (($ci.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {',
    '        [void]$lines.Add("L:$r")',
    '      } elseif ($ci.PSIsContainer) {',
    '        [void]$lines.Add("D:$r")',
    '        Walk-Dir $full $r',
    '      } else {',
    '        $fh = Get-Sha256Hex $full',
    '        [void]$lines.Add(("F:{0}:{1}:{2}" -f $r, $ci.Length, $fh))',
    '      }',
    '    }',
    '  }',
    '  Walk-Dir $target ""',
    '  [string[]]$arr = @($lines | ForEach-Object { [string]$_ })',
    '  $joined = [string]::Join("`n", $arr)',
    '  $sha = [System.Security.Cryptography.SHA256]::Create()',
    '  try {',
    '    $bytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($joined))',
    '    return "DIR:" + ([System.BitConverter]::ToString($bytes).Replace("-", "").ToLowerInvariant())',
    '  } finally {',
    '    $sha.Dispose()',
    '  }',
    '}',
    '$recycled = New-Object System.Collections.ArrayList',
    '$missing = New-Object System.Collections.ArrayList',
    '$skippedChanged = New-Object System.Collections.ArrayList',
    '$failed = New-Object System.Collections.ArrayList',
    '$raw = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8',
    '$parsed = $raw | ConvertFrom-Json',
    '$items = if ($parsed -is [System.Array]) { $parsed } elseif ($null -ne $parsed) { @($parsed) } else { @() }',
    'foreach ($entry in $items) {',
    '  $p = [string]$entry.fullPath',
    '  $vp = [string]$entry.vaultFullPath',
    '  $exp = [string]$entry.expectedDigest',
    '  $expIsDir = [bool]$entry.isDir',
    '  try {',
    '    $canon = [IO.Path]::GetFullPath($p)',
    '    if (-not $canon.StartsWith($pubRoot, [System.StringComparison]::OrdinalIgnoreCase)) {',
    '      [void]$skippedChanged.Add([PSCustomObject]@{ fullPath = $p; reason = "outside-public-desktop" })',
    '      continue',
    '    }',
    '    if (-not (Test-Path -LiteralPath $canon)) {',
    '      [void]$missing.Add($canon)',
    '      continue',
    '    }',
    '    if (-not $vp -or -not (Test-Path -LiteralPath $vp)) {',
    '      [void]$skippedChanged.Add([PSCustomObject]@{ fullPath = $canon; reason = "vault-copy-missing" })',
    '      continue',
    '    }',
    '    $it = Get-Item -LiteralPath $canon -Force',
    '    $isReparse = (($it.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)',
    '    if ($isReparse) {',
    '      [void]$skippedChanged.Add([PSCustomObject]@{ fullPath = $canon; reason = "reparse-point-skipped" })',
    '      continue',
    '    }',
    '    $actualIsDir = ($it.PSIsContainer -and -not $isReparse)',
    '    if ($actualIsDir -ne $expIsDir) {',
    '      [void]$skippedChanged.Add([PSCustomObject]@{ fullPath = $canon; reason = "type-changed-after-confirm" })',
    '      continue',
    '    }',
    '    $livePub = Get-PathDigest $canon',
    '    $liveVault = Get-PathDigest $vp',
    '    if ($livePub -eq "REPARSE_SKIPPED" -or $liveVault -eq "REPARSE_SKIPPED") {',
    '      [void]$skippedChanged.Add([PSCustomObject]@{ fullPath = $canon; reason = "reparse-point-skipped" })',
    '      continue',
    '    }',
    '    if (-not $livePub -or -not $liveVault -or ($livePub -ne $liveVault) -or ($exp -and ($livePub -ne $exp))) {',
    '      [void]$skippedChanged.Add([PSCustomObject]@{ fullPath = $canon; reason = "changed-after-confirm" })',
    '      continue',
    '    }',
    '    if ($actualIsDir) {',
    '      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($canon, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
    '    } else {',
    '      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($canon, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
    '    }',
    '    if (-not (Test-Path -LiteralPath $canon)) {',
    '      [void]$recycled.Add($canon)',
    '    } else {',
    '      [void]$failed.Add([PSCustomObject]@{ fullPath = $canon; reason = "still-exists-after-recycle" })',
    '    }',
    '  } catch {',
    '    [void]$failed.Add([PSCustomObject]@{ fullPath = $p; reason = $_.Exception.Message })',
    '  }',
    '}',
    '$outObj = [PSCustomObject]@{ recycled = @($recycled.ToArray()); missing = @($missing.ToArray()); skippedChanged = @($skippedChanged.ToArray()); failed = @($failed.ToArray()) }',
    '$json = $outObj | ConvertTo-Json -Depth 6',
    '[System.IO.File]::WriteAllText($resultPath, $json, (New-Object System.Text.UTF8Encoding($false)))',
  ].join('\r\n');
}

async function runPublicDesktopCleanupWithRunner(storageInst, rawItems, runElevatedFn) {
  const { verified, missingPaths, skippedChanged } = storageInst.verifyPublicDesktopCopiedItems(rawItems);
  const allMissing = [...missingPaths];
  const allSkipped = [...skippedChanged];

  if (!verified.length) {
    return {
      ok: allSkipped.length === 0,
      removedCount: 0,
      recycledPaths: [],
      missingPaths: allMissing,
      skippedChanged: allSkipped,
      failedPaths: [],
      canceled: false,
      uacInvoked: false,
    };
  }

  const publicDesktopDir = storageInst.getPublicDesktopDir();
  const nonce = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tmpScript = path.join(os.tmpdir(), `desktag-pubclean-${nonce}.ps1`);
  const tmpList = path.join(os.tmpdir(), `desktag-pubclean-${nonce}.json`);
  const tmpResult = path.join(os.tmpdir(), `desktag-pubclean-${nonce}.result.json`);
  const manifestEntries = verified.map(it => ({
    fullPath: it.fullPath,
    vaultFullPath: it.vaultFullPath,
    expectedDigest: it.digest || '',
    isDir: !!it.isDir,
  }));

  const recycledPaths = [];
  const failedPaths = [];
  let canceled = false;

  try {
    fs.writeFileSync(tmpList, JSON.stringify(manifestEntries), 'utf8');
    const psBody = buildPublicDesktopCleanupPs1({
      publicDesktopDir,
      manifestJsonPath: tmpList,
      resultJsonPath: tmpResult,
    });
    fs.writeFileSync(tmpScript, '\uFEFF' + psBody, 'utf8');

    const runOutcome = await runElevatedFn({
      tmpScript,
      tmpList,
      tmpResult,
      manifestEntries,
      publicDesktopDir,
    });

    if (runOutcome && runOutcome.canceled) {
      canceled = true;
    }

    if (fs.existsSync(tmpResult)) {
      const parsed = JSON.parse(fs.readFileSync(tmpResult, 'utf8'));
      const toArr = v => (Array.isArray(v) ? v : (v ? [v] : []));
      for (const p of toArr(parsed.recycled)) recycledPaths.push(String(p));
      for (const p of toArr(parsed.missing)) allMissing.push({ fullPath: String(p), reason: 'missing-at-exec' });
      for (const sc of toArr(parsed.skippedChanged)) {
        allSkipped.push(typeof sc === 'string' ? { fullPath: sc, reason: 'changed-after-confirm' } : sc);
      }
      for (const fl of toArr(parsed.failed)) {
        failedPaths.push(typeof fl === 'string' ? { fullPath: fl, reason: 'recycle-failed' } : fl);
      }
    } else {
      // Result file missing => UAC prompt was denied/canceled or elevated script failed to start
      canceled = true;
      for (const it of verified) {
        if (fs.existsSync(it.fullPath)) failedPaths.push({ fullPath: it.fullPath, reason: 'uac-canceled-or-denied' });
      }
    }
  } catch (err) {
    canceled = true;
    for (const it of verified) {
      if (fs.existsSync(it.fullPath)) failedPaths.push({ fullPath: it.fullPath, reason: err?.message || 'exec-error' });
    }
  } finally {
    try { if (fs.existsSync(tmpScript)) fs.unlinkSync(tmpScript); } catch {}
    try { if (fs.existsSync(tmpList)) fs.unlinkSync(tmpList); } catch {}
    try { if (fs.existsSync(tmpResult)) fs.unlinkSync(tmpResult); } catch {}
  }

  return {
    ok: !canceled && failedPaths.length === 0 && allSkipped.length === 0,
    removedCount: recycledPaths.length,
    recycledPaths,
    missingPaths: allMissing,
    skippedChanged: allSkipped,
    failedPaths,
    canceled,
    uacInvoked: true,
  };
}

module.exports = {
  DeskTagStorage,
  DEFAULT_COLOR_TAGS,
  DEFAULT_TAG_IDS,
  DEFAULT_TAG_EXTENSIONS,
  SYSTEM_DESKTOP_ICONS,
  classifyFile,
  CrossVolumeMoveError,
  safeMoveSync,
  safeMoveAsync,
  safeCopySync,
  safeReplaceFileSync,
  cleanupAbandonedStagingSync,
  getStagingDirForPair,
  getPayloadDir,
  readStageMeta,
  verifyStagingCompletenessSync,
  computeFileSha256Sync,
  computePathDigestSummary,
  resumePendingStageSync,
  resumePendingStageAsync,
  recoverShortcutReplaceSync,
  buildPublicDesktopCleanupPs1,
  runPublicDesktopCleanupWithRunner,
};
