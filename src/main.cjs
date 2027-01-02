'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  dialog,
  shell,
  screen,
  nativeImage,
  globalShortcut,
  clipboard,
  protocol,
  Notification,
} = require('electron');
const { Readable } = require('node:stream');
const { DeskTagStorage, SYSTEM_DESKTOP_ICONS, runPublicDesktopCleanupWithRunner } = require('./storage.cjs');
const { getMimeType, getCardPreviewInfo, getQuickLookData, extractPsdPreview } = require('./preview.cjs');
const { ScreenGuard } = require('./screen-guard.cjs');
const { GlobalSearchEngine } = require('./global-search.cjs');
const { WebsiteStore, normalizeWebsiteUrl, decodeToSafeIconPng, fetchSiteMetadata } = require('./websites.cjs');
const { resolveLanguage, translate, formatMoveText } = require('./i18n.js');

const WIN_HIDE_ICONS_REG = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\HideDesktopIcons\\NewStartPanel';
const WIN_HIDE_ICONS_CLASSIC = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\HideDesktopIcons\\ClassicStartMenu';

function isWinSystemIconVisible(guid) {
  if (process.platform !== 'win32' || !guid) return false;
  try {
    const out = execFileSync('reg.exe', ['query', WIN_HIDE_ICONS_REG, '/v', guid], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (/0x1\b/i.test(out)) return false;
    if (/0x0\b/i.test(out)) return true;
  } catch {
    return guid === SYSTEM_DESKTOP_ICONS.__sys_recyclebin__.guid;
  }
  return false;
}

function refreshWinDesktopShell() {
  if (process.platform !== 'win32') return;
  const ps = [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class DeskRefresh {',
    '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
    '  [DllImport("shell32.dll")] public static extern void SHChangeNotify(int e, int f, IntPtr a, IntPtr b);',
    '  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern IntPtr FindWindow(string cls, string title);',
    '  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);',
    '  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, string lParam, uint flags, uint timeout, out IntPtr res);',
    '  public static void Refresh() {',
    '    IntPtr res;',
    '    SendMessageTimeout((IntPtr)0xffff, 0x001A, IntPtr.Zero, "Policy", 2, 1000, out res);',
    '    SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero);',
    '    IntPtr progman = FindWindow("Progman", null);',
    '    IntPtr defView = FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);',
    '    if (defView == IntPtr.Zero) {',
    '      EnumWindows((h, l) => {',
    '        IntPtr v = FindWindowEx(h, IntPtr.Zero, "SHELLDLL_DefView", null);',
    '        if (v != IntPtr.Zero) { defView = v; return false; }',
    '        return true;',
    '      }, IntPtr.Zero);',
    '    }',
    '    if (defView != IntPtr.Zero) PostMessage(defView, 0x0111, (IntPtr)0x7103, IntPtr.Zero);',
    '  }',
    '}',
    '"@',
    '[DeskRefresh]::Refresh()',
  ].join('\r\n');
  try {
    spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {}
}

function setWinSystemIconHidden(guid, hide) {
  if (process.platform !== 'win32' || !guid) return false;
  try {
    const val = hide ? '1' : '0';
    execFileSync('reg.exe', ['add', WIN_HIDE_ICONS_REG, '/v', guid, '/t', 'REG_DWORD', '/d', val, '/f'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    try {
      execFileSync('reg.exe', ['add', WIN_HIDE_ICONS_CLASSIC, '/v', guid, '/t', 'REG_DWORD', '/d', val, '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {}
    refreshWinDesktopShell();
    return true;
  } catch {
    return false;
  }
}

function expandWinEnv(str) {
  if (!str || typeof str !== 'string') return '';
  return str.replace(/%([^%]+)%/g, (m, key) => {
    for (const [ek, ev] of Object.entries(process.env)) {
      if (ek.toLowerCase() === key.toLowerCase()) return ev;
    }
    return m;
  });
}

function makeSystemIconSvgDataUrl(kind) {
  const svg = kind === '__sys_thispc__'
    ? `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 64 64"><rect x="6" y="10" width="52" height="34" rx="5" fill="#1e293b" stroke="#60a5fa" stroke-width="2.6"/><rect x="11" y="15" width="42" height="24" rx="2.5" fill="#0f172a"/><path d="M18 29l7-6 6 5 9-8 6 6v9H18z" fill="#38bdf8" opacity="0.85"/><line x1="25" y1="44" x2="22" y2="52" stroke="#94a3b8" stroke-width="3" stroke-linecap="round"/><line x1="39" y1="44" x2="42" y2="52" stroke="#94a3b8" stroke-width="3" stroke-linecap="round"/><line x1="18" y1="53" x2="46" y2="53" stroke="#cbd5e1" stroke-width="3.2" stroke-linecap="round"/></svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 64 64"><path d="M16 18h32l-3.4 34a4 4 0 0 1-4 3.6H23.4a4 4 0 0 1-4-3.6L16 18Z" fill="#262626" stroke="#a3a3a3" stroke-width="2.5"/><path d="M12 18h40" stroke="#d4d4d4" stroke-width="3" stroke-linecap="round"/><path d="M24 18v-4a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v4" fill="none" stroke="#d4d4d4" stroke-width="2.6"/><line x1="25" y1="26" x2="26.5" y2="46" stroke="#9ca3af" stroke-width="2.4" stroke-linecap="round"/><line x1="32" y1="26" x2="32" y2="46" stroke="#9ca3af" stroke-width="2.4" stroke-linecap="round"/><line x1="39" y1="26" x2="37.5" y2="46" stroke="#9ca3af" stroke-width="2.4" stroke-linecap="round"/></svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64');
}

// Register streaming custom media scheme BEFORE app.whenReady()
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'desktag-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      bypassCSP: false,
    },
  },
]);

const APP_ID = app.isPackaged ? 'com.laishu.tuckin' : 'com.laishu.tuckin.dev';
const PKG_VERSION = (() => {
  try { return String(require('../package.json').version || '1.0.0'); }
  catch { return '1.0.0'; }
})();
function getDisplayVersion() {
  const parts = PKG_VERSION.split('.');
  if (parts.length >= 3 && parts[2] === '0') return `${parts[0]}.${parts[1]}`;
  return PKG_VERSION;
}
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID);
}

// Keep background memory footprint lean while staying crisp and responsive
try {
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
  app.commandLine.appendSwitch('js-flags', '--max-old-space-size=256');
} catch {}

// Allow transparent window smoothly on both Win & Mac
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

const RAW_ASSETS_DIR = path.join(__dirname, '..', 'assets');
const UNPACKED_ASSETS_DIR = RAW_ASSETS_DIR.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
const ASSETS_DIR = fs.existsSync(UNPACKED_ASSETS_DIR) ? UNPACKED_ASSETS_DIR : RAW_ASSETS_DIR;
const APP_ICON_PATH = path.join(ASSETS_DIR, process.platform === 'win32' ? 'app-icon.ico' : 'app-icon.png');
const DRAG_ICON_PATH = path.join(ASSETS_DIR, 'drag-icon.png');

let storage = null;
let websiteStore = null;
let screenGuard = null;
let globalSearch = null;
const allowedSearchMediaPaths = new Set();
let lastSearchStatusEmit = 0;
let edgeGuardChecking = false;
let overlayWin = null;
let tray = null;
let fsWatcher = null;
let fsWatchTimer = 0;
const linkedWatchers = new Map();
let linkedWatchTimer = 0;
let desktopWatcher = null;
let publicDesktopWatcher = null;
let desktopSweepTimer = null;
const pendingDesktopTimers = new Map();
const pendingPublicCleanupPaths = new Set();
const dismissedPublicPaths = new Set();
let publicCleanupPromptTimer = null;
const recentlyRestoredPaths = new Map(); // normalizedPath -> expiresAtMs

// Overlay & edge-trigger state
let isOpen = false;
let isIgnoringMouse = false;
let lockOpen = false;
let hasBlockingModal = false;
let isNativeDragging = false;
let hideOverlayDuringDrag = false;
let hitRects = [];
let activeDisplayId = null;
let edgeDwellStart = 0;
let leaveStart = 0;
let openGraceUntil = 0;
let hideWindowTimer = 0;
let idleMainMemTimer = 0;
let cursorTimer = null;
let reminderTimer = null;
let reminderWin = null;
let reminderWinReady = false;
const reminderQueue = [];
let currentReminder = null;
let isDraggingEdgeHint = false;
let edgeHintDragTimer = null;
let edgeHintDragState = null;
let isQuitting = false;

// LRU thumbnail cache (bounded to keep main process RAM lean)
const thumbCache = new Map();
const MAX_THUMB_CACHE = 80;

function getThumbCached(key) {
  if (!thumbCache.has(key)) return undefined;
  const val = thumbCache.get(key);
  thumbCache.delete(key);
  thumbCache.set(key, val);
  return val;
}

function setThumbCached(key, val) {
  if (thumbCache.has(key)) thumbCache.delete(key);
  thumbCache.set(key, val);
  if (thumbCache.size > MAX_THUMB_CACHE) {
    const oldest = thumbCache.keys().next().value;
    thumbCache.delete(oldest);
  }
}

function getTargetDisplay(cursorPt) {
  const settings = storage.getSettings();
  if (settings.monitorMode === 'active') {
    if (cursorPt) {
      return screen.getDisplayNearestPoint(cursorPt);
    }
    if (activeDisplayId != null) {
      const all = screen.getAllDisplays();
      const matched = all.find(d => d.id === activeDisplayId);
      if (matched) return matched;
    }
    try {
      const pt = screen.getCursorScreenPoint();
      if (pt) return screen.getDisplayNearestPoint(pt);
    } catch {}
  }
  return screen.getPrimaryDisplay();
}

function getEdgeHintCenter(display, settings) {
  const wa = display.workArea;
  const edge = settings?.dockEdge || 'left';
  const ratio = Number.isFinite(Number(settings?.edgeHintOffsetRatio))
    ? Math.max(0.05, Math.min(0.95, Number(settings.edgeHintOffsetRatio)))
    : 0.5;
  if (edge === 'top') {
    const usableW = Math.max(1, wa.width - 128);
    return { cx: Math.round(wa.x + 64 + usableW * ratio), cy: wa.y + 5 };
  }
  const usableH = Math.max(1, wa.height - 128);
  return {
    cx: edge === 'right' ? (wa.x + wa.width - 5) : (wa.x + 5),
    cy: Math.round(wa.y + 64 + usableH * ratio),
  };
}

function syncWindowBoundsToDisplay(display, collapsedHintOnly = false) {
  if (!overlayWin || overlayWin.isDestroyed() || !display) return;
  const wa = display.workArea;
  let target;
  if (collapsedHintOnly) {
    // Shrink to ONLY the tiny 10x128px (or 128x10px) edge-hint pill region positioned at edgeHintOffsetRatio!
    const s = storage?.getSettings() || {};
    const edge = s.dockEdge || 'left';
    const { cx, cy } = getEdgeHintCenter(display, s);
    if (edge === 'right') {
      target = { x: wa.x + wa.width - 10, y: Math.max(wa.y, Math.min(wa.y + wa.height - 128, cy - 64)), width: 10, height: 128 };
    } else if (edge === 'top') {
      target = { x: Math.max(wa.x, Math.min(wa.x + wa.width - 128, cx - 64)), y: wa.y, width: 128, height: 10 };
    } else {
      target = { x: wa.x, y: Math.max(wa.y, Math.min(wa.y + wa.height - 128, cy - 64)), width: 10, height: 128 };
    }
  } else {
    target = { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
  }
  const cur = overlayWin.getBounds();
  if (
    cur.x !== target.x ||
    cur.y !== target.y ||
    cur.width !== target.width ||
    cur.height !== target.height
  ) {
    try { overlayWin.setResizable(true); } catch {}
    try { overlayWin.setMinimumSize(1, 1); } catch {}
    overlayWin.setBounds(target, false);
    try { overlayWin.setResizable(false); } catch {}
  }
  activeDisplayId = display.id;
}

function setIgnoreMouse(ignore, force = false) {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  if (!force && isIgnoringMouse === ignore) return;
  isIgnoringMouse = ignore;
  try {
    overlayWin.setIgnoreMouseEvents(ignore, { forward: false });
  } catch {
    overlayWin.setIgnoreMouseEvents(ignore);
  }
}

function notifyRenderer(channel, payload) {
  if (overlayWin && !overlayWin.isDestroyed() && overlayWin.webContents) {
    overlayWin.webContents.send(channel, payload);
  }
}

function openOverlay(display = null, opts = {}) {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  if (hideWindowTimer) {
    clearTimeout(hideWindowTimer);
    hideWindowTimer = 0;
  }
  if (idleMainMemTimer) {
    clearTimeout(idleMainMemTimer);
    idleMainMemTimer = 0;
  }
  const targetDisplay = display || getTargetDisplay(screen.getCursorScreenPoint());
  syncWindowBoundsToDisplay(targetDisplay);

  const wasOpen = isOpen;
  isOpen = true;
  edgeDwellStart = 0;
  leaveStart = 0;
  openGraceUntil = Date.now() + ((opts.focus || opts.openModal) ? 2200 : 260);

  if (!overlayWin.isVisible()) {
    if (opts.focus) {
      overlayWin.show();
      overlayWin.focus();
    } else {
      overlayWin.showInactive();
    }
  } else if (opts.focus) {
    overlayWin.focus();
  }

  // Re-assert top-most cleanly on Win & Mac
  if (process.platform === 'darwin') {
    overlayWin.setAlwaysOnTop(true, 'floating', 1);
  } else {
    overlayWin.setAlwaysOnTop(true, 'screen-saver');
  }

  if (!wasOpen) {
    // Allow immediate interaction over drawer area (exact rects will follow)
    setIgnoreMouse(false);
    notifyRenderer('overlay:state', { open: true, pinned: storage.getSettings().pinned });
  }
  if (opts.openModal) {
    notifyRenderer('overlay:open-modal', opts.openModal);
  }
  rebuildTrayMenu();
}

function closeOverlay(force = false) {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  if (!force && (lockOpen || storage.getSettings().pinned)) return;
  if (!isOpen) return;

  isOpen = false;
  edgeDwellStart = 0;
  leaveStart = 0;
  hitRects = [];
  setIgnoreMouse(true, true);
  notifyRenderer('overlay:state', { open: false, pinned: storage.getSettings().pinned });

  if (hideWindowTimer) clearTimeout(hideWindowTimer);
  const showHint = storage.getSettings().showEdgeHint;
  hideWindowTimer = setTimeout(() => {
    hideWindowTimer = 0;
    if (!isOpen && overlayWin && !overlayWin.isDestroyed()) {
      setIgnoreMouse(true, true);
      if (showHint) {
        syncWindowBoundsToDisplay(getTargetDisplay(null), true);
      } else {
        overlayWin.hide();
      }
    }
  }, 210);
  if (idleMainMemTimer) clearTimeout(idleMainMemTimer);
  idleMainMemTimer = setTimeout(() => {
    idleMainMemTimer = 0;
    if (!isOpen) {
      thumbCache.clear();
      allowedSearchMediaPaths.clear();
    }
  }, 30000);
  if (globalSearch) {
    // Auto-unload 900k search index after 90s idle in background (reloads from SSD in ~0.27s on next search focus)
    globalSearch.scheduleIdleUnload(90000);
  }
  rebuildTrayMenu();
}

function sampleEdgeHintDragPoint(st, pt) {
  if (!st || !pt) return;
  const dist = Math.hypot(pt.x - st.startX, pt.y - st.startY);
  if (!st.moved) {
    if (dist < 4) return;
    st.moved = true;
  }
  const disp = getTargetDisplay(pt);
  const wa = disp.workArea;
  if (disp.id !== st.displayId) {
    st.displayId = disp.id;
    activeDisplayId = disp.id;
    syncWindowBoundsToDisplay(disp, false);
  }

  let nextEdge = st.edge;
  const distLeft = Math.abs(pt.x - wa.x);
  const distRight = Math.abs((wa.x + wa.width) - pt.x);
  const distTop = Math.abs(pt.y - wa.y);
  if (distTop < 64 && distTop < distLeft && distTop < distRight) {
    nextEdge = 'top';
  } else if (distRight < 72 && distRight < distLeft) {
    nextEdge = 'right';
  } else if (distLeft < 72) {
    nextEdge = 'left';
  }
  if (nextEdge !== st.edge) {
    st.edge = nextEdge;
    // Switching edges resets grab offset so the strip aligns directly under the cursor on the new edge
    st.grabOffsetX = 0;
    st.grabOffsetY = 0;
  }

  if (st.edge === 'top') {
    const usableW = Math.max(1, wa.width - 128);
    st.ratio = Math.max(0.05, Math.min(0.95, ((pt.x - st.grabOffsetX) - (wa.x + 64)) / usableW));
  } else {
    const usableH = Math.max(1, wa.height - 128);
    st.ratio = Math.max(0.05, Math.min(0.95, ((pt.y - st.grabOffsetY) - (wa.y + 64)) / usableH));
  }
}

function finishEdgeHintDrag({ commit = true } = {}) {
  if (edgeHintDragTimer) {
    clearInterval(edgeHintDragTimer);
    edgeHintDragTimer = null;
  }
  if (!isDraggingEdgeHint) {
    if (!isOpen && overlayWin && !overlayWin.isDestroyed()) {
      setIgnoreMouse(true, true);
    }
    return;
  }
  isDraggingEdgeHint = false;
  const st = edgeHintDragState;
  edgeHintDragState = null;

  if (commit && st) {
    try {
      const finalPt = screen.getCursorScreenPoint();
      sampleEdgeHintDragPoint(st, finalPt);
    } catch {}
  }

  let next = storage ? storage.getSettings() : null;
  if (commit && st && st.moved && storage) {
    next = storage.updateSettings({
      dockEdge: st.edge,
      edgeHintOffsetRatio: Number(st.ratio.toFixed(4)),
      showEdgeHint: true,
    });
    activeDisplayId = st.displayId;
  } else if (st) {
    // Abnormal cancel or no actual movement (<4px): keep original saved settings and display untouched
    activeDisplayId = st.initDisplayId;
  }

  if (next) {
    notifyRenderer('edge-hint:dragging', {
      active: false,
      dockEdge: next.dockEdge,
      ratio: next.edgeHintOffsetRatio,
    });
    notifyRenderer('settings:updated', next);
  } else {
    notifyRenderer('edge-hint:dragging', { active: false });
  }
  rebuildTrayMenu();

  // Always restore click-through & collapsed tiny strip on the preserved target display
  if (!isOpen && overlayWin && !overlayWin.isDestroyed()) {
    setIgnoreMouse(true, true);
    if (!next || next.showEdgeHint) {
      syncWindowBoundsToDisplay(getTargetDisplay(null), true);
      if (!overlayWin.isVisible()) overlayWin.showInactive();
    } else {
      overlayWin.hide();
    }
  }
}

function toggleOverlay(focus = true) {
  if (isOpen) {
    closeOverlay(true);
  } else {
    openOverlay(null, { focus });
  }
}

function pointInAnyHitRect(lx, ly, pad = 10) {
  for (const r of hitRects) {
    if (
      lx >= r.left - pad &&
      lx <= r.right + pad &&
      ly >= r.top - pad &&
      ly <= r.bottom + pad
    ) {
      return true;
    }
  }
  return false;
}

function isPointInEdgeTrigger(pt, display, settings, extraPad = 0) {
  const triggerW = Math.max(2, settings.edgeTriggerWidth || 4) + extraPad;
  const edge = settings.dockEdge || 'left';
  const mode = settings.triggerZoneMode || 'center'; // 'hint' | 'center' | 'full'
  const b = display.bounds;
  const wa = display.workArea;

  if (edge === 'right') {
    const bRight = b.x + b.width;
    const waRight = wa.x + wa.width;
    const inPhysical = pt.x >= bRight - triggerW && pt.x <= bRight + 2;
    const inWorkArea = waRight < bRight && pt.x >= waRight - triggerW && pt.x <= waRight + 2;
    if (!inPhysical && !inWorkArea) return false;
    if (mode === 'hint') {
      const { cy } = getEdgeHintCenter(display, settings);
      const halfH = 46 + 8 + extraPad;
      return pt.y >= cy - halfH && pt.y <= cy + halfH;
    }
    const mY = mode === 'full' ? 8 : Math.round(wa.height * 0.2);
    return pt.y >= wa.y + mY && pt.y <= wa.y + wa.height - mY;
  }

  if (edge === 'top') {
    const inPhysical = pt.y >= b.y - 1 && pt.y <= b.y + triggerW;
    const inWorkArea = wa.y > b.y && pt.y >= wa.y - 1 && pt.y <= wa.y + triggerW;
    if (!inPhysical && !inWorkArea) return false;
    if (mode === 'hint') {
      const { cx } = getEdgeHintCenter(display, settings);
      const halfW = 48 + 8 + extraPad;
      return pt.x >= cx - halfW && pt.x <= cx + halfW;
    }
    const mX = mode === 'full' ? 8 : Math.round(wa.width * 0.2);
    return pt.x >= wa.x + mX && pt.x <= wa.x + wa.width - mX;
  }

  const inPhysical = pt.x >= b.x - 1 && pt.x <= b.x + triggerW;
  const inWorkArea = wa.x > b.x && pt.x >= wa.x - 1 && pt.x <= wa.x + triggerW;
  if (!inPhysical && !inWorkArea) return false;
  if (mode === 'hint') {
    const { cy } = getEdgeHintCenter(display, settings);
    const halfH = 46 + 8 + extraPad;
    return pt.y >= cy - halfH && pt.y <= cy + halfH;
  }
  const mY = mode === 'full' ? 8 : Math.round(wa.height * 0.2);
  return pt.y >= wa.y + mY && pt.y <= wa.y + wa.height - mY;
}

function startCursorPolling() {
  if (cursorTimer) clearInterval(cursorTimer);
  cursorTimer = setInterval(() => {
    if (!overlayWin || overlayWin.isDestroyed() || isQuitting) return;
    const settings = storage.getSettings();
    let pt;
    try {
      pt = screen.getCursorScreenPoint();
    } catch {
      return;
    }

    if (!isOpen) {
      if (isDraggingEdgeHint || settings.edgeAutoPopup === false) {
        edgeDwellStart = 0;
        return;
      }
      const display = getTargetDisplay(pt);
      const inTrigger = isPointInEdgeTrigger(pt, display, settings, 0);

      if (inTrigger) {
        if (!edgeDwellStart) edgeDwellStart = Date.now();
        if (Date.now() - edgeDwellStart >= (settings.edgeTriggerDelayMs ?? 80)) {
          if (edgeGuardChecking) return;
          edgeGuardChecking = true;
          Promise.resolve(screenGuard ? screenGuard.queryState() : { fullscreen: false, maximized: false, onDesktop: true })
            .then(guard => {
              if (isOpen || isQuitting || !overlayWin || overlayWin.isDestroyed()) return;
              // Always block edge auto-popup during any fullscreen app/video/game!
              if (guard.fullscreen) {
                edgeDwellStart = 0;
                return;
              }
              const curSettings = storage.getSettings();
              const scope = curSettings.edgeTriggerScope || 'block-fullscreen';
              if (scope === 'block-maximized' && guard.maximized) {
                edgeDwellStart = 0;
                return;
              }
              if (scope === 'desktop-only' && !guard.onDesktop) {
                edgeDwellStart = 0;
                return;
              }
              // Re-confirm cursor is still inside the configured trigger zone after the ~2ms Win32 check
              let ptNow;
              try { ptNow = screen.getCursorScreenPoint(); } catch { return; }
              const curDisplay = getTargetDisplay(ptNow);
              if (isPointInEdgeTrigger(ptNow, curDisplay, curSettings, 4)) {
                openOverlay(curDisplay, { focus: false });
              } else {
                edgeDwellStart = 0;
              }
            })
            .catch(() => {})
            .finally(() => { edgeGuardChecking = false; });
        }
      } else {
        edgeDwellStart = 0;
      }
      return;
    }

    // While expanded: compute window-local coordinates for accurate cross-platform click-through
    if (hideOverlayDuringDrag) {
      setIgnoreMouse(true);
      leaveStart = 0;
      return;
    }

    const edge = settings.dockEdge || 'left';
    const triggerW = Math.max(2, settings.edgeTriggerWidth || 4);
    const bounds = overlayWin.getBounds();
    const lx = pt.x - bounds.x;
    const ly = pt.y - bounds.y;

    const fallbackInDrawer = edge === 'right'
      ? lx >= bounds.width - 285
      : edge === 'top'
        ? ly <= 122
        : lx <= 285;
    const inHit = hasBlockingModal || (hitRects.length > 0 ? pointInAnyHitRect(lx, ly, 4) : fallbackInDrawer);
    const farOutside = !hasBlockingModal && hitRects.length > 0 && !pointInAnyHitRect(lx, ly, 52);
    const edgePad = Math.max(6, triggerW + 2);
    const inDockEdge = edge === 'right'
      ? (lx >= bounds.width - edgePad && lx <= bounds.width + 2 && ly >= 10 && ly <= bounds.height - 10)
      : edge === 'top'
        ? (ly >= -2 && ly <= edgePad && lx >= 12 && lx <= bounds.width - 12)
        : (lx >= -2 && lx <= edgePad && ly >= 10 && ly <= bounds.height - 10);

    if (inHit || inDockEdge) {
      setIgnoreMouse(false);
      leaveStart = 0;
    } else {
      setIgnoreMouse(true);
      if (isNativeDragging) {
        // User pulled the file outside the bubble/drawer -> ghost overlay out of the way so they can drop onto ANY app behind it (e.g. WeChat)!
        hideOverlayDuringDrag = true;
        notifyRenderer('overlay:drag-ghost', true);
        leaveStart = 0;
      } else if (!settings.pinned && !lockOpen && !hasBlockingModal && (farOutside || Date.now() >= openGraceUntil)) {
        if (!leaveStart) leaveStart = Date.now();
        const baseDelay = settings.autoHideDelayMs ?? 160;
        // Distance-aware snappy collapse: moving decisively far out (>52px) cuts wait in half!
        const effectiveDelay = farOutside ? Math.min(baseDelay, 80) : baseDelay;
        if (Date.now() - leaveStart >= effectiveDelay) {
          closeOverlay(false);
        }
      } else {
        leaveStart = 0;
      }
    }
  }, 30);
}

function setupFileWatcher() {
  if (fsWatcher) {
    try { fsWatcher.close(); } catch {}
    fsWatcher = null;
  }
  const dir = storage.getSettings().storageDir;
  if (!dir || !fs.existsSync(dir)) return;
  try {
    const onWatchEvent = () => {
      if (fsWatchTimer) clearTimeout(fsWatchTimer);
      fsWatchTimer = setTimeout(() => {
        fsWatchTimer = 0;
        notifyRenderer('files:changed', { reason: 'fs-watch' });
      }, 260);
    };
    try {
      fsWatcher = fs.watch(dir, { recursive: true }, onWatchEvent);
    } catch {
      fsWatcher = fs.watch(dir, { recursive: false }, onWatchEvent);
    }
    fsWatcher.on('error', () => {
      // Ignore transient watcher errors (e.g. directory renamed)
    });
  } catch (err) {
    console.warn('[DeskTag] fs.watch unavailable:', err?.message || err);
  }
}

function stopLinkedFolderWatchers() {
  for (const w of linkedWatchers.values()) {
    try { w.close(); } catch {}
  }
  linkedWatchers.clear();
}

function setupLinkedFolderWatchers() {
  stopLinkedFolderWatchers();
  if (!storage) return;
  for (const lf of storage.getLinkedFolders()) {
    if (!lf.exists) continue;
    try {
      const w = fs.watch(lf.dirPath, { recursive: false }, () => {
        if (linkedWatchTimer) clearTimeout(linkedWatchTimer);
        linkedWatchTimer = setTimeout(() => {
          notifyRenderer('files:changed', { reason: 'linked-watch', linkId: lf.id });
        }, 350);
      });
      w.on('error', () => {});
      linkedWatchers.set(lf.id, w);
    } catch {}
  }
}

function normWatchKey(p) {
  const r = path.resolve(p || '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function markRecentlyRestored(fullPath, ttlMs = 90000) {
  if (!fullPath) return;
  recentlyRestoredPaths.set(normWatchKey(fullPath), Date.now() + ttlMs);
}

function isRecentlyRestored(fullPath) {
  const now = Date.now();
  for (const [k, exp] of recentlyRestoredPaths.entries()) {
    if (exp <= now) recentlyRestoredPaths.delete(k);
  }
  return recentlyRestoredPaths.has(normWatchKey(fullPath));
}

async function elevateRemovePublicDesktopFiles(rawItems) {
  if (process.platform !== 'win32' || !storage) {
    return {
      ok: true,
      removedCount: 0,
      recycledPaths: [],
      missingPaths: [],
      skippedChanged: [],
      failedPaths: [],
      canceled: false,
      uacInvoked: false,
    };
  }
  lockOpen = true;
  try {
    const res = await runPublicDesktopCleanupWithRunner(storage, rawItems, async ({ tmpScript }) => {
      const elevatedCmd = `Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${tmpScript.replace(/'/g, "''")}')`;
      return await new Promise(resolve => {
        const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', elevatedCmd], {
          stdio: 'ignore',
          windowsHide: true,
        });
        child.on('exit', code => resolve({ canceled: code !== 0 }));
        child.on('error', () => resolve({ canceled: true }));
      });
    });
    if (res.removedCount > 0) refreshWinDesktopShell();
    return res;
  } finally {
    lockOpen = false;
  }
}

function stopDesktopAutoWatcher() {
  if (desktopWatcher) {
    try { desktopWatcher.close(); } catch {}
    desktopWatcher = null;
  }
  if (publicDesktopWatcher) {
    try { publicDesktopWatcher.close(); } catch {}
    publicDesktopWatcher = null;
  }
  if (desktopSweepTimer) {
    clearInterval(desktopSweepTimer);
    desktopSweepTimer = null;
  }
  if (publicCleanupPromptTimer) {
    clearTimeout(publicCleanupPromptTimer);
    publicCleanupPromptTimer = null;
  }
  for (const t of pendingDesktopTimers.values()) clearTimeout(t);
  pendingDesktopTimers.clear();
}

function setupDesktopAutoWatcher() {
  stopDesktopAutoWatcher();
  const s = storage.getSettings();
  if (!s.autoWatchDesktop) return;
  const desktopDir = storage.desktopDir;
  if (!desktopDir || !fs.existsSync(desktopDir)) return;
  if (normWatchKey(desktopDir) === normWatchKey(s.storageDir)) return;

  const scheduleCheck = (fullPath, prevSize = -1, prevMtime = -1, stableCount = 0, attempts = 0, requireMatchedSuffix = false) => {
    const key = normWatchKey(fullPath);
    if (pendingDesktopTimers.has(key)) clearTimeout(pendingDesktopTimers.get(key));

    const timer = setTimeout(async () => {
      pendingDesktopTimers.delete(key);
      if (isQuitting || !storage.getSettings().autoWatchDesktop) return;
      if (isRecentlyRestored(fullPath)) return;
      if (!fs.existsSync(fullPath)) return;
      if (storage.shouldSkipAutoDesktopFile(fullPath)) return;

      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        return;
      }

      const curSize = stat.isDirectory() ? -2 : stat.size;
      const curMtime = Math.round(stat.mtimeMs);
      if (prevSize === curSize && prevMtime === curMtime) {
        const nextStable = stableCount + 1;
        if (nextStable >= 1) {
          const res = await storage.autoIngestDesktopPathAsync(fullPath, { requireMatchedSuffix });
          if (res?.ok && res.added?.length) {
            notifyRenderer('files:changed', { reason: 'desktop-auto' });
            notifyRenderer('desktop:auto-ingested', {
              fileName: res.fileName,
              tagName: res.tagName,
            });
          } else if (res?.partial) {
            // Partial cross-volume failure: stop blind auto-retry and surface persistent recovery bar!
            notifyRenderer('files:changed', { reason: 'desktop-auto-partial' });
          } else if (attempts < 12 && res?.errors?.length) {
            const firstErr = res.errors[0];
            const retryable = !firstErr?.partial
              && !firstErr?.stagingDir
              && !firstErr?.conflicts?.length
              && firstErr?.errorCode !== 'CROSS_VOLUME_RESUME_CONFLICT'
              && firstErr?.errorCode !== 'STAGING_INTEGRITY_FAILED'
              && firstErr?.errorCode !== 'JOURNAL_WRITE_FAILED'
              && firstErr?.errorCode !== 'SRC_MODIFIED_DURING_MOVE'
              && firstErr?.errorCode !== 'SRC_CHANGED_DURING_MOVE';
            if (retryable) {
              scheduleCheck(fullPath, curSize, curMtime, 0, attempts + 1, requireMatchedSuffix);
            }
          }
          return;
        }
        scheduleCheck(fullPath, curSize, curMtime, nextStable, attempts + 1, requireMatchedSuffix);
        return;
      }

      if (attempts < 45) {
        scheduleCheck(fullPath, curSize, curMtime, 0, attempts + 1, requireMatchedSuffix);
      }
    }, 900);

    pendingDesktopTimers.set(key, timer);
  };

  // Sweep existing desktop files matching any configured suffix (including default tag suffixes like .lnk / .docx / .png / .mp4)
  const sweepMatchingSuffixFiles = () => {
    if (isQuitting || !storage.getSettings().autoWatchDesktop) return;
    let entries = [];
    try {
      entries = fs.readdirSync(desktopDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) continue;
      const fullPath = path.join(desktopDir, ent.name);
      if (isRecentlyRestored(fullPath)) continue;
      if (storage.shouldSkipAutoDesktopFile(fullPath)) continue;
      if (!storage.findMatchedSuffixTag(fullPath)) continue;
      if (pendingDesktopTimers.has(normWatchKey(fullPath))) continue;
      scheduleCheck(fullPath, -1, -1, 0, 0, true);
    }
  };

  // Public Desktop auto-watch: copy matching shortcuts into Tuck In, then show a 1-click UAC cleanup card
  const publicDesktopDir = storage.getPublicDesktopDir();
  const queuePublicCleanupCard = () => {
    if (publicCleanupPromptTimer) clearTimeout(publicCleanupPromptTimer);
    publicCleanupPromptTimer = setTimeout(() => {
      publicCleanupPromptTimer = null;
      if (isQuitting || !storage.getSettings().autoWatchDesktop) return;
      const activePaths = [...pendingPublicCleanupPaths].filter(p => fs.existsSync(p) && !dismissedPublicPaths.has(normWatchKey(p)));
      pendingPublicCleanupPaths.clear();
      if (!activePaths.length) return;
      for (const p of activePaths) pendingPublicCleanupPaths.add(p);
      const firstBase = path.basename(activePaths[0]);
      const msgText = activePaths.length === 1
        ? `已将公用桌面「${firstBase}」自动收入收纳箱，是否授权移出桌面？`
        : `已将公用桌面 ${activePaths.length} 个新项目（${firstBase} 等）自动收入收纳箱，是否一键授权移出桌面？`;
      enqueueReminder({
        id: `__pubdesk_${Date.now()}`,
        kind: 'public-desktop',
        paths: activePaths,
        dateStr: 'C:\\Users\\Public\\Desktop',
        remindTime: '需管理员授权',
        text: msgText,
        playSound: false,
        labels: {
          title: 'Tuck In · 公用桌面自动收纳',
          done: '授权移出桌面',
          snooze: '暂不移出',
        },
      }, { skipOsToast: true });
    }, 1200);
  };

  const handlePublicDesktopPath = (fullPath, requireMatchedSuffix = true) => {
    if (isQuitting || !storage.getSettings().autoWatchDesktop) return;
    if (!fullPath || !fs.existsSync(fullPath)) return;
    const key = normWatchKey(fullPath);
    if (isRecentlyRestored(fullPath) || dismissedPublicPaths.has(key)) return;
    if (storage.shouldSkipAutoDesktopFile(fullPath)) return;
    if (requireMatchedSuffix && !storage.findMatchedSuffixTag(fullPath)) return;
    const res = storage.autoIngestPublicDesktopPath(fullPath, { requireMatchedSuffix });
    if (res?.ok) {
      if (res.copied) {
        notifyRenderer('files:changed', { reason: 'public-desktop-auto' });
      }
      if (!pendingPublicCleanupPaths.has(fullPath)) {
        pendingPublicCleanupPaths.add(fullPath);
        queuePublicCleanupCard();
      }
    }
  };

  const sweepPublicDesktopFiles = () => {
    if (!publicDesktopDir || !fs.existsSync(publicDesktopDir)) return;
    if (isQuitting || !storage.getSettings().autoWatchDesktop) return;
    let entries = [];
    try { entries = fs.readdirSync(publicDesktopDir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.isDirectory()) continue;
      handlePublicDesktopPath(path.join(publicDesktopDir, ent.name), true);
    }
  };

  try {
    desktopWatcher = fs.watch(desktopDir, { recursive: false }, (_eventType, filename) => {
      if (!filename || isQuitting) return;
      const fullPath = path.join(desktopDir, String(filename));
      if (isRecentlyRestored(fullPath)) return;
      if (storage.shouldSkipAutoDesktopFile(fullPath)) return;
      if (!fs.existsSync(fullPath)) return;
      scheduleCheck(fullPath, -1, -1, 0, 0, false);
    });
    desktopWatcher.on('error', () => {});
  } catch (err) {
    console.warn('[DeskTag] desktop auto-watcher unavailable:', err?.message || err);
  }

  if (publicDesktopDir && fs.existsSync(publicDesktopDir)) {
    try {
      publicDesktopWatcher = fs.watch(publicDesktopDir, { recursive: false }, (_eventType, filename) => {
        if (!filename || isQuitting) return;
        const fullPath = path.join(publicDesktopDir, String(filename));
        setTimeout(() => handlePublicDesktopPath(fullPath, true), 900);
      });
      publicDesktopWatcher.on('error', () => {});
    } catch {}
  }

  // Run an initial sweep shortly after startup/toggle, plus a lightweight 15s safety-net sweep
  setTimeout(() => {
    sweepMatchingSuffixFiles();
    sweepPublicDesktopFiles();
  }, 1500);
  desktopSweepTimer = setInterval(() => {
    sweepMatchingSuffixFiles();
    sweepPublicDesktopFiles();
  }, 15000);
}

function applySystemIntegration() {
  const s = storage.getSettings();
  // Launch at login (Win + Mac)
  try {
    if (app.isPackaged) {
      app.setLoginItemSettings({
        openAtLogin: !!s.openAtLogin,
        openAsHidden: true,
      });
    }
  } catch {}

  // Global shortcut
  globalShortcut.unregisterAll();
  if (s.enableShortcut && s.globalShortcut) {
    try {
      globalShortcut.register(s.globalShortcut, () => toggleOverlay(true));
    } catch (err) {
      console.warn('[DeskTag] register shortcut failed:', err?.message || err);
    }
  }

  // Edge hint visibility when collapsed (shrink to tiny pill + force OS click-through!)
  if (!isOpen && !isDraggingEdgeHint && overlayWin && !overlayWin.isDestroyed()) {
    setIgnoreMouse(true, true);
    if (s.showEdgeHint) {
      syncWindowBoundsToDisplay(getTargetDisplay(null), true);
      if (!overlayWin.isVisible()) overlayWin.showInactive();
    } else {
      overlayWin.hide();
    }
  }
}

function rebuildTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const s = storage.getSettings();
  const lang = resolveLanguage(s.language, app.getLocale());
  const tr = (k, vars) => translate(lang, k, vars);
  const shortDir = s.storageDir.length > 34
    ? '…' + s.storageDir.slice(-33)
    : s.storageDir;

  const edgeLabel = s.dockEdge === 'right'
    ? tr('trayEdgeRight')
    : (s.dockEdge === 'top' ? tr('trayEdgeTop') : tr('trayEdgeLeft'));
  const setDockEdge = dockEdge => {
    const next = storage.updateSettings({ dockEdge });
    applySystemIntegration();
    notifyRenderer('settings:updated', next);
    rebuildTrayMenu();
    openOverlay(null, { focus: false });
  };

  const menu = Menu.buildFromTemplate([
    {
      label: isOpen ? tr('trayClose') : tr('trayOpen'),
      click: () => toggleOverlay(true),
    },
    {
      label: tr('trayPin', { edge: edgeLabel }),
      type: 'checkbox',
      checked: !!s.pinned,
      click: item => {
        const next = storage.updateSettings({ pinned: !!item.checked });
        notifyRenderer('settings:updated', next);
        if (next.pinned && !isOpen) openOverlay(null, { focus: false });
        rebuildTrayMenu();
      },
    },
    {
      label: tr('trayLayout'),
      submenu: [
        {
          label: tr('trayDirLeft'),
          type: 'radio',
          checked: (s.dockEdge || 'left') === 'left',
          click: () => setDockEdge('left'),
        },
        {
          label: tr('trayDirRight'),
          type: 'radio',
          checked: s.dockEdge === 'right',
          click: () => setDockEdge('right'),
        },
        {
          label: tr('trayDirTop'),
          type: 'radio',
          checked: s.dockEdge === 'top',
          click: () => setDockEdge('top'),
        },
        { type: 'separator' },
        {
          label: tr('trayAutoPopup'),
          type: 'checkbox',
          checked: s.edgeAutoPopup !== false,
          click: item => {
            const next = storage.updateSettings({ edgeAutoPopup: !!item.checked });
            notifyRenderer('settings:updated', next);
            rebuildTrayMenu();
          },
        },
        { type: 'separator' },
        {
          label: tr('trayScopeFull'),
          type: 'radio',
          checked: (s.edgeTriggerScope || 'block-fullscreen') === 'block-fullscreen',
          click: () => {
            const next = storage.updateSettings({ edgeTriggerScope: 'block-fullscreen' });
            notifyRenderer('settings:updated', next);
            rebuildTrayMenu();
          },
        },
        {
          label: tr('trayScopeMax'),
          type: 'radio',
          checked: s.edgeTriggerScope === 'block-maximized',
          click: () => {
            const next = storage.updateSettings({ edgeTriggerScope: 'block-maximized' });
            notifyRenderer('settings:updated', next);
            rebuildTrayMenu();
          },
        },
        {
          label: tr('trayScopeDesk'),
          type: 'radio',
          checked: s.edgeTriggerScope === 'desktop-only',
          click: () => {
            const next = storage.updateSettings({ edgeTriggerScope: 'desktop-only' });
            notifyRenderer('settings:updated', next);
            rebuildTrayMenu();
          },
        },
        { type: 'separator' },
        {
          label: tr('trayHintOnly'),
          type: 'radio',
          checked: s.triggerZoneMode === 'hint',
          click: () => {
            const next = storage.updateSettings({ triggerZoneMode: 'hint' });
            notifyRenderer('settings:updated', next);
            rebuildTrayMenu();
          },
        },
        {
          label: tr('trayCenterOnly'),
          type: 'radio',
          checked: !s.triggerZoneMode || s.triggerZoneMode === 'center',
          click: () => {
            const next = storage.updateSettings({ triggerZoneMode: 'center' });
            notifyRenderer('settings:updated', next);
            rebuildTrayMenu();
          },
        },
        {
          label: tr('trayFullEdge'),
          type: 'radio',
          checked: s.triggerZoneMode === 'full',
          click: () => {
            const next = storage.updateSettings({ triggerZoneMode: 'full' });
            notifyRenderer('settings:updated', next);
            rebuildTrayMenu();
          },
        },
        { type: 'separator' },
        {
          label: tr('trayResetEdgeHint'),
          click: () => {
            const next = storage.updateSettings({ edgeHintOffsetRatio: 0.5, showEdgeHint: true });
            applySystemIntegration();
            notifyRenderer('settings:updated', next);
            rebuildTrayMenu();
          },
        },
        {
          label: tr('trayOpenLayoutSet'),
          click: () => openOverlay(null, { focus: true, openModal: 'settings' }),
        },
      ],
    },
    { type: 'separator' },
    {
      label: `${tr('trayOpenDir')} (${shortDir})`,
      click: () => {
        storage.ensureStorageDir();
        shell.openPath(storage.getSettings().storageDir);
      },
    },
    {
      label: tr('trayChangeDir'),
      click: async () => {
        await pickStorageDirectory();
      },
    },
    {
      label: tr('trayOrganize'),
      click: () => openOverlay(null, { focus: true, openModal: 'organize' }),
    },
    {
      label: tr('traySettings'),
      click: () => openOverlay(null, { focus: true, openModal: 'settings' }),
    },
    { type: 'separator' },
    {
      label: tr('trayAutoStart'),
      type: 'checkbox',
      checked: !!s.openAtLogin,
      click: item => {
        const next = storage.updateSettings({ openAtLogin: !!item.checked });
        applySystemIntegration();
        notifyRenderer('settings:updated', next);
        rebuildTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: tr('trayQuit'),
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setToolTip(`${tr('trayTooltip', { edge: edgeLabel })} · v${getDisplayVersion()}`);
  tray.setContextMenu(menu);
}

function createTray() {
  const iconFile = process.platform === 'darwin'
    ? path.join(ASSETS_DIR, 'tray-iconTemplate.png')
    : path.join(ASSETS_DIR, 'tray-icon.png');
  const img = nativeImage.createFromPath(iconFile);
  if (process.platform === 'darwin') {
    img.setTemplateImage(true);
  }
  tray = new Tray(img);
  tray.setToolTip('Tuck In（进来）— 鼠标滑至屏幕边缘唤出');
  tray.on('click', () => {
    if (process.platform !== 'darwin') {
      toggleOverlay(true);
    }
  });
  rebuildTrayMenu();
}

async function pickStorageDirectory() {
  lockOpen = true;
  try {
    const cur = storage.getSettings().storageDir;
    const parentWin = overlayWin && !overlayWin.isDestroyed() ? overlayWin : undefined;
    const res = await dialog.showOpenDialog(parentWin, {
      title: '选择归档根目录',
      defaultPath: fs.existsSync(cur) ? cur : app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths?.length) {
      return { canceled: true };
    }

    const chosenDir = res.filePaths[0];
    const effectiveDir = storage.resolveEffectiveStorageDir(chosenDir);
    const usingDesktopHiddenVault = storage.isDesktopHiddenVault(effectiveDir);
    if (path.resolve(effectiveDir).toLowerCase() === path.resolve(cur).toLowerCase()) {
      return { canceled: true };
    }

    const itemCount = storage.getStorageDirItemCount(cur);
    let moveFiles = false;
    if (itemCount > 0) {
      const desktopNote = usingDesktopHiddenVault
        ? '\n\n提示：检测到选择了电脑桌面目录，Tuck In 将自动存入桌面隐藏收纳箱（.TuckIn收纳箱），文件照常收纳且不会再摆在桌面上，点击「打开目录」可随时查看。'
        : '';
      const choice = await dialog.showMessageBox(parentWin, {
        type: 'question',
        title: '更换归档根目录',
        message: `检测到原归档目录中有 ${itemCount} 个文件/文件夹，是否一键迁移到新位置？`,
        detail: `原目录：${cur}\n新目录：${effectiveDir}\n\n选择「一键迁移」将把已收纳文件、标签子文件夹及归类索引一并安全移至新目录（跨盘会先校验完整再移除原文件）。${desktopNote}`,
        buttons: ['一键迁移到新目录', '仅切换目录（不迁移）', '取消'],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      });
      if (choice.response === 2) {
        return { canceled: true };
      }
      moveFiles = choice.response === 0;
    }

    const mig = await storage.migrateStorageDirectoryAsync(chosenDir, moveFiles);
    const uiLang = resolveLanguage(storage.getSettings().language);
    const formatStageDetails = errs => {
      const lines = [];
      for (const e of (errs || [])) {
        if (e.stagingDir) {
          const uniq = Array.isArray(e.onlyInStaging) && e.onlyInStaging.length
            ? ` (${translate(uiLang, 'mvMigLabelOnlyStaging')}: ${e.onlyInStaging.slice(0, 6).join(', ')})`
            : '';
          lines.push(`${e.name} -> ${e.stagingDir}${uniq}`);
        }
      }
      return lines.slice(0, 6).join('\n');
    };

    if (!mig.ok && !mig.switchedStorageDir) {
      const remainList = Array.isArray(mig.remainingInOldDir) && mig.remainingInOldDir.length
        ? `\n${translate(uiLang, 'mvMigLabelPending')}: ${mig.remainingInOldDir.slice(0, 8).join(', ')}`
        : '';
      const stageNotes = formatStageDetails(mig.errors);
      const stageBlock = stageNotes ? `\n\n${translate(uiLang, 'mvMigLabelStaging')}:\n${stageNotes}` : '';
      await dialog.showMessageBox(parentWin, {
        type: 'warning',
        title: translate(uiLang, 'mvMigDlgTitleIncomplete'),
        message: mig.error || translate(uiLang, 'mvMigDlgTitleIncomplete'),
        detail: `${translate(uiLang, 'mvMigLabelOldDir')}: ${mig.oldDir || cur}\n${translate(uiLang, 'mvMigLabelTargetDir')}: ${mig.targetDir || effectiveDir}${remainList}${stageBlock}`,
        buttons: ['OK'],
      });
      if (mig.hasUniqueStagedFiles) notifyRenderer('files:changed', { reason: 'migrate-partial' });
      return {
        canceled: true,
        ok: false,
        partial: !!mig.partial,
        hasUniqueStagedFiles: !!mig.hasUniqueStagedFiles,
        sourceEmpty: !!mig.sourceEmpty,
        stagingItems: mig.stagingItems || [],
        error: mig.error,
        errors: mig.errors || [],
      };
    }

    if (mig.partial && mig.errors?.length) {
      const remainList = (mig.remainingInOldDir || []).slice(0, 8).join(', ');
      const stageNotes = formatStageDetails(mig.errors);
      const stageBlock = stageNotes ? `\n\n${translate(uiLang, 'mvMigLabelStaging')}:\n${stageNotes}` : '';
      await dialog.showMessageBox(parentWin, {
        type: 'warning',
        title: translate(uiLang, 'mvMigDlgTitlePartial'),
        message: mig.error || formatMoveText(uiLang, 'mvMigPartialSwitched', { moved: mig.movedCount || 0, failed: mig.errors.length }),
        detail: `${translate(uiLang, 'mvMigLabelOldDir')}: ${mig.oldDir || cur}\n${translate(uiLang, 'mvMigLabelTargetDir')}: ${mig.targetDir || effectiveDir}\n${translate(uiLang, 'mvMigLabelPending')}: ${remainList}${stageBlock}`,
        buttons: ['OK'],
      });
    }

    const nextSettings = mig.settings;
    if (usingDesktopHiddenVault && process.platform === 'win32') {
      refreshWinDesktopShell();
    }
    setupFileWatcher();
    setupDesktopAutoWatcher();
    notifyRenderer('settings:updated', nextSettings);
    notifyRenderer('files:changed', { reason: 'dir-changed' });
    rebuildTrayMenu();
    return {
      canceled: false,
      ok: !!mig.ok,
      partial: !!mig.partial,
      hasUniqueStagedFiles: !!mig.hasUniqueStagedFiles,
      sourceEmpty: !!mig.sourceEmpty,
      stagingItems: mig.stagingItems || [],
      storageDir: nextSettings.storageDir,
      oldDir: mig.oldDir || cur,
      remainingInOldDir: mig.remainingInOldDir || [],
      settings: nextSettings,
      migrated: moveFiles,
      movedCount: mig.movedCount || 0,
      usedDesktopHiddenVault: usingDesktopHiddenVault,
      errors: mig.errors || [],
    };
  } finally {
    lockOpen = false;
  }
}

function createOverlayWindow() {
  const primary = screen.getPrimaryDisplay();
  const wa = primary.workArea;
  const s = storage.getSettings();
  const shouldOpenOnBoot = !process.argv.includes('--hidden')
    && (process.argv.includes('--open') || !!s.pinned);

  // Start directly at the tiny collapsed edge-hint strip bounds when booting silently so Chromium GPU never allocates a full-screen swapchain!
  let initBounds = { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
  if (!shouldOpenOnBoot) {
    const edge = s.dockEdge || 'left';
    const { cx, cy } = getEdgeHintCenter(primary, s);
    if (edge === 'right') {
      initBounds = { x: wa.x + wa.width - 10, y: Math.max(wa.y, Math.min(wa.y + wa.height - 128, cy - 64)), width: 10, height: 128 };
    } else if (edge === 'top') {
      initBounds = { x: Math.max(wa.x, Math.min(wa.x + wa.width - 128, cx - 64)), y: wa.y, width: 128, height: 10 };
    } else {
      initBounds = { x: wa.x, y: Math.max(wa.y, Math.min(wa.y + wa.height - 128, cy - 64)), width: 10, height: 128 };
    }
  }

  overlayWin = new BrowserWindow({
    x: initBounds.x,
    y: initBounds.y,
    width: initBounds.width,
    height: initBounds.height,
    title: 'Tuck In',
    icon: APP_ICON_PATH,
    transparent: true,
    frame: false,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (process.platform === 'darwin') {
    overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    overlayWin.setAlwaysOnTop(true, 'floating', 1);
  } else {
    overlayWin.setAlwaysOnTop(true, 'screen-saver');
  }

  overlayWin.setMenuBarVisibility(false);
  // Immediately enforce OS click-through on the fresh HWND before anything can ever be shown!
  setIgnoreMouse(true, true);
  overlayWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  overlayWin.once('ready-to-show', () => {
    // Start silently in the tray/menu bar by default (no flash-open & auto-hide).
    // Only open immediately if user explicitly pinned the drawer or passed --open.
    if (shouldOpenOnBoot) {
      syncWindowBoundsToDisplay(primary, false);
      openOverlay(primary, { focus: false });
    } else {
      setIgnoreMouse(true, true);
      if (storage.getSettings().showEdgeHint) {
        syncWindowBoundsToDisplay(primary, true);
        overlayWin.showInactive();
      }
    }
  });

  overlayWin.on('blur', () => {
    if (isDraggingEdgeHint) {
      finishEdgeHintDrag({ commit: false });
      return;
    }
    if (!isOpen || isQuitting || isNativeDragging || lockOpen || hasBlockingModal) return;
    if (storage?.getSettings()?.pinned) return;
    try {
      const pt = screen.getCursorScreenPoint();
      const b = overlayWin.getBounds();
      const lx = pt.x - b.x;
      const ly = pt.y - b.y;
      if (hitRects.length > 0 && !pointInAnyHitRect(lx, ly, 6)) {
        closeOverlay(false);
      }
    } catch {}
  });

  overlayWin.on('hide', () => {
    if (isDraggingEdgeHint) {
      finishEdgeHintDrag({ commit: false });
    }
  });

  overlayWin.webContents.on('render-process-gone', () => {
    if (isDraggingEdgeHint) {
      finishEdgeHintDrag({ commit: false });
    }
  });

  overlayWin.webContents.on('did-start-navigation', () => {
    if (isDraggingEdgeHint) {
      finishEdgeHintDrag({ commit: false });
    }
  });

  overlayWin.on('closed', () => {
    if (isDraggingEdgeHint) {
      finishEdgeHintDrag({ commit: false });
    }
    overlayWin = null;
  });
}

function registerIpc() {
  ipcMain.handle('app:init', () => ({
    appVersion: getDisplayVersion(),
    isWindowsStore: Boolean(process.windowsStore),
    settings: storage.getSettings(),
    tags: storage.getTags(),
    files: storage.listFiles(),
    linkedFolders: storage.getLinkedFolders(),
    calendarTodos: storage.getCalendarTodos(),
    websites: websiteStore ? websiteStore.getState() : { folders: [], items: [], totalCount: 0 },
    open: isOpen,
  }));

  ipcMain.handle('files:list', () => ({
    tags: storage.getTags(),
    files: storage.listFiles(),
    linkedFolders: storage.getLinkedFolders(),
    settings: storage.getSettings(),
  }));

  ipcMain.handle('settings:update', (_ev, patch) => {
    const prev = storage.getSettings();
    const next = storage.updateSettings(patch);
    if (next.storageDir !== prev.storageDir) setupFileWatcher();
    if (next.autoWatchDesktop !== prev.autoWatchDesktop || next.storageDir !== prev.storageDir) {
      setupDesktopAutoWatcher();
    }
    applySystemIntegration();
    rebuildTrayMenu();
    notifyRenderer('settings:updated', next);
    return next;
  });

  ipcMain.handle('settings:pick-dir', () => pickStorageDirectory());

  // Mapped / Linked Local Folders (zero-copy live mirror of arbitrary OS folders)
  ipcMain.handle('links:pick-and-add', async () => {
    lockOpen = true;
    try {
      const parentWin = overlayWin && !overlayWin.isDestroyed() ? overlayWin : undefined;
      const res = await dialog.showOpenDialog(parentWin, {
        title: '选择要映射到 Tuck In 的本地文件夹',
        properties: ['openDirectory'],
      });
      if (res.canceled || !res.filePaths?.length) return { canceled: true };
      const out = storage.addLinkedFolder(res.filePaths[0]);
      setupLinkedFolderWatchers();
      return { canceled: false, ...out, linkedFolders: storage.getLinkedFolders() };
    } finally {
      lockOpen = false;
    }
  });

  ipcMain.handle('links:list-files', (_ev, { linkId, subRel }) => {
    return storage.listLinkedFolderFiles(linkId, subRel || '');
  });

  ipcMain.handle('links:rename', (_ev, { linkId, name }) => {
    const res = storage.renameLinkedFolder(linkId, name);
    return { ...res, linkedFolders: storage.getLinkedFolders() };
  });

  ipcMain.handle('links:remove', (_ev, { linkId }) => {
    const res = storage.removeLinkedFolder(linkId);
    setupLinkedFolderWatchers();
    return { ...res, linkedFolders: storage.getLinkedFolders() };
  });

  ipcMain.handle('links:ingest', (_ev, { linkId, subRel, filePaths, mode }) => {
    const res = storage.ingestIntoLinkedFolder(linkId, subRel || '', filePaths, mode);
    const listed = storage.listLinkedFolderFiles(linkId, subRel || '');
    return { ...res, ...listed, linkedFolders: storage.getLinkedFolders() };
  });

  ipcMain.handle('links:rename-file', (_ev, { linkId, relPath, newName }) => {
    const res = storage.renameLinkedFileOnDisk(linkId, relPath, newName);
    return { ...res, linkedFolders: storage.getLinkedFolders() };
  });

  // Website Bookmarks (dedicated storage, SSRF-safe metadata/icon fetch, open-by-ID only)
  const isTrustedOverlaySender = ev => {
    if (!overlayWin || overlayWin.isDestroyed() || !ev?.sender) return false;
    if (ev.sender !== overlayWin.webContents) return false;
    try {
      const url = ev.senderFrame?.url || ev.sender.getURL() || '';
      return url.startsWith('file://');
    } catch {
      return false;
    }
  };

  ipcMain.handle('websites:list', ev => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    return { ok: true, ...websiteStore.getState() };
  });

  ipcMain.handle('websites:reload', ev => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const res = websiteStore.reloadFromDisk();
    if (res?.state) notifyRenderer('websites:updated', res.state);
    return res;
  });

  ipcMain.handle('websites:create-folder', (ev, { name } = {}) => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const res = websiteStore.createFolder(name);
    if (res?.state) notifyRenderer('websites:updated', res.state);
    return res;
  });

  ipcMain.handle('websites:rename-folder', (ev, { folderId, name } = {}) => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const res = websiteStore.renameFolder(folderId, name);
    if (res?.state) notifyRenderer('websites:updated', res.state);
    return res;
  });

  ipcMain.handle('websites:delete-folder', (ev, { folderId, migrateToFolderId, uncategorizedLabel } = {}) => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const res = websiteStore.deleteFolder(folderId, migrateToFolderId || null, uncategorizedLabel || '未分类');
    if (res?.state) notifyRenderer('websites:updated', res.state);
    return res;
  });

  ipcMain.handle('websites:reorder-folders', (ev, { orderedIds } = {}) => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const res = websiteStore.reorderFolders(orderedIds);
    if (res?.state) notifyRenderer('websites:updated', res.state);
    return res;
  });

  ipcMain.handle('websites:save-item', (ev, payload = {}) => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const res = websiteStore.saveItem(payload, nativeImage);
    if (res?.state) notifyRenderer('websites:updated', res.state);
    return res;
  });

  ipcMain.handle('websites:delete-item', (ev, { itemId } = {}) => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const res = websiteStore.deleteItem(itemId);
    if (res?.state) notifyRenderer('websites:updated', res.state);
    return res;
  });

  ipcMain.handle('websites:move-item', (ev, { itemId, targetFolderId, targetIndex } = {}) => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const res = websiteStore.moveItem(itemId, targetFolderId, targetIndex);
    if (res?.state) notifyRenderer('websites:updated', res.state);
    return res;
  });

  ipcMain.handle('websites:reorder-items', (ev, { folderId, orderedIds } = {}) => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const res = websiteStore.reorderItems(folderId, orderedIds);
    if (res?.state) notifyRenderer('websites:updated', res.state);
    return res;
  });

  ipcMain.handle('websites:fetch-meta', async (ev, { url } = {}) => {
    if (!isTrustedOverlaySender(ev)) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    try {
      return await fetchSiteMetadata(url, nativeImage);
    } catch (err) {
      return { ok: false, errorCode: 'WEB_FETCH_FAILED', detail: err?.message || String(err), error: err?.message || '获取站点信息失败' };
    }
  });

  ipcMain.handle('websites:pick-icon', async ev => {
    if (!isTrustedOverlaySender(ev)) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    lockOpen = true;
    try {
      const parentWin = overlayWin && !overlayWin.isDestroyed() ? overlayWin : undefined;
      const curLang = resolveLanguage(storage.getSettings()?.language || 'auto', app.getLocale());
      const res = await dialog.showOpenDialog(parentWin, {
        title: translate(curLang, 'webIconPickDialogTitle'),
        filters: [{ name: translate(curLang, 'webIconPickFilter'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'ico', 'bmp'] }],
        properties: ['openFile'],
      });
      if (res.canceled || !res.filePaths?.length) return { canceled: true };
      const fp = res.filePaths[0];
      const st = fs.statSync(fp);
      if (!st.isFile() || st.size > 5 * 1024 * 1024) {
        return { canceled: false, ok: false, errorCode: 'WEB_ICON_TOO_LARGE', error: '图片文件过大或无效（最大支持 5MB）' };
      }
      const rawBuf = fs.readFileSync(fp);
      let img = nativeImage.createFromBuffer(rawBuf);
      if (!img || img.isEmpty()) {
        // Retry with ICO extractor fallback
        const safePng = decodeToSafeIconPng(rawBuf.subarray(0, Math.min(rawBuf.length, 512 * 1024)), nativeImage);
        if (!safePng) return { canceled: false, ok: false, errorCode: 'WEB_ICON_PARSE_FAILED', error: '无法解析该图片文件' };
        return {
          canceled: false,
          ok: true,
          iconDataUrl: `data:image/png;base64,${safePng.toString('base64')}`,
          iconPngBase64: safePng.toString('base64'),
        };
      }
      const sz = img.getSize();
      if (sz.width > 128 || sz.height > 128) {
        const scale = Math.min(128 / sz.width, 128 / sz.height);
        img = img.resize({
          width: Math.max(16, Math.round(sz.width * scale)),
          height: Math.max(16, Math.round(sz.height * scale)),
          quality: 'best',
        });
      }
      const png = img.toPNG();
      if (!png || !png.length) return { canceled: false, ok: false, errorCode: 'WEB_ICON_PARSE_FAILED', error: '无法生成图标预览' };
      return {
        canceled: false,
        ok: true,
        iconDataUrl: `data:image/png;base64,${png.toString('base64')}`,
        iconPngBase64: png.toString('base64'),
      };
    } catch (err) {
      return { canceled: false, ok: false, errorCode: 'WEB_ICON_PARSE_FAILED', detail: err?.message || String(err), error: '读取图片失败：' + (err?.message || String(err)) };
    } finally {
      lockOpen = false;
    }
  });

  ipcMain.handle('websites:open', async (ev, { itemId } = {}) => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const item = websiteStore.getItemById(itemId);
    if (!item) return { ok: false, errorCode: 'WEB_ITEM_NOT_FOUND', error: '收藏条目不存在' };
    const norm = normalizeWebsiteUrl(item.url);
    if (!norm.ok) return { ok: false, errorCode: norm.errorCode || 'WEB_URL_INVALID', error: norm.error };
    try {
      await shell.openExternal(norm.url);
      return { ok: true, url: norm.url };
    } catch (err) {
      return { ok: false, errorCode: 'WEB_OPEN_FAILED', detail: err?.message || String(err), error: '无法打开浏览器：' + (err?.message || String(err)) };
    }
  });

  ipcMain.handle('websites:copy-url', (ev, { itemId } = {}) => {
    if (!isTrustedOverlaySender(ev) || !websiteStore) return { ok: false, errorCode: 'WEB_UNAUTHORIZED', error: 'Unauthorized' };
    const item = websiteStore.getItemById(itemId);
    if (!item) return { ok: false, errorCode: 'WEB_ITEM_NOT_FOUND', error: '收藏条目不存在' };
    clipboard.writeText(item.url);
    return { ok: true, url: item.url };
  });

  // Perpetual Calendar Todos & Reminders
  ipcMain.handle('calendar:list', () => ({
    ok: true,
    calendarTodos: storage.getCalendarTodos(),
  }));
  ipcMain.handle('calendar:add', (_ev, { dateStr, text, remindTime }) => {
    return storage.addCalendarTodo(dateStr, text, remindTime);
  });
  ipcMain.handle('calendar:toggle', (_ev, { dateStr, todoId }) => {
    return storage.toggleCalendarTodo(dateStr, todoId);
  });
  ipcMain.handle('calendar:update', (_ev, { dateStr, todoId, patch }) => {
    return storage.updateCalendarTodo(dateStr, todoId, patch);
  });
  ipcMain.handle('calendar:delete', (_ev, { dateStr, todoId }) => {
    return storage.deleteCalendarTodo(dateStr, todoId);
  });
  ipcMain.handle('calendar:test-reminder', () => {
    const now = new Date();
    const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const remindTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const labels = getReminderLabels();
    enqueueReminder({
      id: `__test_${Date.now()}`,
      dateStr,
      remindTime,
      text: labels.testText,
      isTest: true,
    }, { skipOsToast: false });
    return { ok: true };
  });

  // Instant Full-Disk Global Search (Everything-like in-memory index)
  ipcMain.handle('search:query', (_ev, { query, filter, limit } = {}) => {
    if (!globalSearch) {
      return { ok: true, query: String(query || ''), items: [], totalMatched: 0, elapsedMs: 0, status: { indexing: false, totalCount: 0, drives: [] } };
    }
    const res = globalSearch.search(query, { filter, limit });
    if (res?.items?.length) {
      if (allowedSearchMediaPaths.size > 4000) allowedSearchMediaPaths.clear();
      for (const it of res.items) {
        if (it?.fullPath && !it.isDirectory) {
          allowedSearchMediaPaths.add(path.resolve(it.fullPath).toLowerCase());
        }
      }
    }
    return res;
  });

  ipcMain.handle('search:warmup', () => {
    if (!globalSearch) return { indexing: false, totalCount: 0, drives: [], loaded: false };
    globalSearch.ensureLoaded({ allowBackgroundRefresh: true });
    return globalSearch.getStatus();
  });

  ipcMain.handle('search:status', () => {
    return globalSearch ? globalSearch.getStatus() : { indexing: false, totalCount: 0, drives: [] };
  });

  ipcMain.handle('search:reindex', () => {
    if (!globalSearch) return { indexing: false, totalCount: 0, drives: [] };
    globalSearch.startBackgroundIndex(true);
    return globalSearch.getStatus();
  });

  ipcMain.on('reminder:done', (_ev, { dateStr, todoId, isTest } = {}) => {
    if (!isTest && storage && dateStr && todoId) {
      storage.updateCalendarTodo(dateStr, todoId, { done: true });
      notifyRenderer('calendar:updated', storage.getCalendarTodos());
    }
    advanceOrCloseReminder();
  });

  ipcMain.on('reminder:snooze', (_ev, { dateStr, todoId, minutes = 10, isTest } = {}) => {
    if (!isTest && storage && dateStr && todoId) {
      storage.snoozeCalendarTodo(dateStr, todoId, minutes);
      notifyRenderer('calendar:updated', storage.getCalendarTodos());
    }
    advanceOrCloseReminder();
  });

  ipcMain.on('reminder:open-calendar', () => {
    advanceOrCloseReminder();
    openOverlay(null, { focus: true, openModal: 'calendar' });
  });

  ipcMain.on('reminder:dismiss', () => {
    advanceOrCloseReminder();
  });

  ipcMain.on('reminder:clean-public', async (_ev, { paths = [] } = {}) => {
    advanceOrCloseReminder();
    const list = Array.isArray(paths) ? paths : [];
    for (const p of list) pendingPublicCleanupPaths.delete(p);
    const out = await elevateRemovePublicDesktopFiles(list);
    if (out.canceled) {
      // If user clicked No on UAC, don't immediately re-nag in this session
      for (const p of list) {
        if (fs.existsSync(p)) dismissedPublicPaths.add(normWatchKey(p));
      }
    }
  });

  ipcMain.on('reminder:dismiss-public', (_ev, { paths = [] } = {}) => {
    const list = Array.isArray(paths) ? paths : [];
    for (const p of list) {
      pendingPublicCleanupPaths.delete(p);
      dismissedPublicPaths.add(normWatchKey(p));
    }
    advanceOrCloseReminder();
  });

  ipcMain.handle('config:export', async () => {
    lockOpen = true;
    try {
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      const res = await dialog.showSaveDialog(overlayWin && !overlayWin.isDestroyed() ? overlayWin : undefined, {
        title: '导出 Tuck In 配置备份',
        defaultPath: path.join(app.getPath('desktop'), `TuckIn-config-${stamp}.json`),
        filters: [{ name: 'Tuck In 配置文件 (*.json)', extensions: ['json'] }],
      });
      if (res.canceled || !res.filePath) return { canceled: true };
      const payload = storage.exportConfigBackup();
      fs.writeFileSync(res.filePath, JSON.stringify(payload, null, 2), 'utf8');
      return { canceled: false, ok: true, filePath: res.filePath };
    } catch (err) {
      return { canceled: false, ok: false, error: err?.message || String(err) };
    } finally {
      lockOpen = false;
    }
  });

  ipcMain.handle('config:import', async () => {
    lockOpen = true;
    try {
      const res = await dialog.showOpenDialog(overlayWin && !overlayWin.isDestroyed() ? overlayWin : undefined, {
        title: '选择 Tuck In 配置备份文件',
        defaultPath: app.getPath('desktop'),
        filters: [{ name: 'Tuck In 配置文件 (*.json)', extensions: ['json'] }],
        properties: ['openFile'],
      });
      if (res.canceled || !res.filePaths?.length) return { canceled: true };
      const rawText = fs.readFileSync(res.filePaths[0], 'utf8');
      const parsed = JSON.parse(rawText);
      const out = storage.importConfigBackup(parsed);
      if (!out.ok) return { canceled: false, ...out };
      setupFileWatcher();
      setupLinkedFolderWatchers();
      setupDesktopAutoWatcher();
      applySystemIntegration();
      rebuildTrayMenu();
      const nextSettings = storage.getSettings();
      notifyRenderer('settings:updated', nextSettings);
      notifyRenderer('files:changed', { reason: 'config-imported' });
      return {
        canceled: false,
        ...out,
        settings: nextSettings,
        tags: storage.getTags(),
        files: storage.listFiles(),
        linkedFolders: storage.getLinkedFolders(),
        calendarTodos: storage.getCalendarTodos(),
      };
    } catch (err) {
      return { canceled: false, ok: false, error: '无法解析配置文件：' + (err?.message || String(err)) };
    } finally {
      lockOpen = false;
    }
  });

  ipcMain.handle('tags:add-custom', (_ev, { color, name, extensions }) => {
    const tag = storage.addCustomTag(color, name, extensions);
    setupDesktopAutoWatcher();
    return { ok: true, tag, tags: storage.getTags() };
  });

  ipcMain.handle('tags:set-extensions', (_ev, { tagId, extensions }) => {
    const res = storage.setTagExtensions(tagId, extensions);
    setupDesktopAutoWatcher();
    return { ...res, tags: storage.getTags() };
  });

  ipcMain.handle('tags:reset-extensions', (_ev, { tagId }) => {
    const res = storage.resetTagExtensions(tagId);
    setupDesktopAutoWatcher();
    return { ...res, tags: storage.getTags() };
  });

  ipcMain.handle('tags:rename', (_ev, { tagId, name }) => {
    const res = storage.renameTag(tagId, name);
    return { ...res, tags: storage.getTags(), files: storage.listFiles() };
  });

  ipcMain.handle('tags:delete-custom', (_ev, { tagId }) => {
    const res = storage.deleteCustomTag(tagId);
    return { ...res, tags: storage.getTags(), files: storage.listFiles() };
  });

  ipcMain.handle('tags:save-order', (_ev, { tagId, order }) => {
    return storage.saveTagOrder(tagId, order);
  });

  ipcMain.handle('tags:reorder', (_ev, { orderedIds }) => {
    return storage.reorderTags(orderedIds);
  });

  ipcMain.handle('apps:merge-folder', (_ev, { sourceRelPath, targetRelPath, folderName }) => {
    const res = storage.mergeAppsIntoFolder(sourceRelPath, targetRelPath, folderName);
    return { ...res, files: storage.listFiles(), tags: storage.getTags() };
  });

  ipcMain.handle('apps:merge-folder-batch', (_ev, { sourceRelPaths, targetRelPath, folderName }) => {
    const res = storage.mergeAppsIntoFolderBatch(sourceRelPaths, targetRelPath, folderName);
    return { ...res, files: storage.listFiles(), tags: storage.getTags() };
  });

  ipcMain.handle('apps:remove-from-folder', (_ev, { childRelPath }) => {
    const res = storage.removeItemFromAppFolder(childRelPath);
    return { ...res, files: storage.listFiles(), tags: storage.getTags() };
  });

  ipcMain.handle('apps:ungroup-folder', (_ev, { folderRelPath }) => {
    const res = storage.ungroupAppFolder(folderRelPath);
    return { ...res, files: storage.listFiles(), tags: storage.getTags() };
  });

  ipcMain.handle('files:assign-tag', (_ev, { relPath, tagId }) => {
    const res = storage.assignFileTag(relPath, tagId);
    return { ...res, files: storage.listFiles(), tags: storage.getTags() };
  });

  ipcMain.handle('files:assign-tag-batch', (_ev, { relPaths, tagId }) => {
    const res = storage.assignFilesTag(relPaths, tagId);
    return { ...res, files: storage.listFiles(), tags: storage.getTags() };
  });

  ipcMain.handle('files:ingest', async (_ev, { filePaths, tagId, mode }) => {
    const res = await storage.ingestExternalFilesAsync(filePaths, tagId, mode);
    return { ...res, files: storage.listFiles(), tags: storage.getTags() };
  });

  ipcMain.handle('files:pick-and-import', async (_ev, { tagId }) => {
    lockOpen = true;
    try {
      const res = await dialog.showOpenDialog(overlayWin, {
        title: '选择要收纳的文件',
        properties: ['openFile', 'multiSelections'],
      });
      if (res.canceled || !res.filePaths?.length) return { canceled: true };
      const out = await storage.ingestExternalFilesAsync(res.filePaths, tagId);
      return { canceled: false, ...out, files: storage.listFiles(), tags: storage.getTags() };
    } finally {
      lockOpen = false;
    }
  });

  ipcMain.handle('files:rename', (_ev, { relPath, newName }) => {
    const res = storage.renameFileOnDisk(relPath, newName);
    return { ...res, files: storage.listFiles() };
  });

  ipcMain.handle('files:restore-origin', async (_ev, { relPath }) => {
    // Prevent desktop auto-watcher from immediately re-ingesting a file the user intentionally restored!
    const files = storage.listFiles();
    const targetFile = files.find(f => f.relPath === relPath);
    if (targetFile) {
      const expectedDest = targetFile.originPath || path.join(storage.desktopDir, targetFile.name);
      markRecentlyRestored(expectedDest, 120000);
    }
    const res = await storage.restoreFileToOriginAsync(relPath);
    if (res?.restoredSystemIconGuid) {
      setWinSystemIconHidden(res.restoredSystemIconGuid, false);
    }
    if (res?.restoredTo) markRecentlyRestored(res.restoredTo, 120000);
    return { ...res, files: storage.listFiles() };
  });

  ipcMain.handle('files:restore-origin-batch', async (_ev, { relPaths }) => {
    const list = Array.isArray(relPaths) ? relPaths : [];
    const files = storage.listFiles();
    const byRel = new Map(files.map(f => [f.relPath, f]));
    let restoredCount = 0;
    const errors = [];
    for (const relPath of list) {
      const targetFile = byRel.get(relPath);
      if (targetFile) {
        const expectedDest = targetFile.originPath || path.join(storage.desktopDir, targetFile.name);
        markRecentlyRestored(expectedDest, 120000);
      }
      const res = await storage.restoreFileToOriginAsync(relPath);
      if (res?.ok) {
        restoredCount++;
        if (res.restoredSystemIconGuid) setWinSystemIconHidden(res.restoredSystemIconGuid, false);
        if (res.restoredTo) markRecentlyRestored(res.restoredTo, 120000);
      } else {
        errors.push({
          relPath,
          error: res?.error || '还原失败',
          errorCode: res?.errorCode || 'RESTORE_FAILED',
          partial: !!res?.partial,
          sourceDir: res?.sourceDir || null,
          targetDir: res?.targetDir || null,
          stagingDir: res?.stagingDir || null,
          onlyInStaging: res?.onlyInStaging || [],
          remainingInSource: res?.remainingInSource || [],
        });
      }
    }
    return {
      ok: errors.length === 0 && restoredCount > 0,
      partial: (restoredCount > 0 && errors.length > 0) || errors.some(e => e.partial),
      restoredCount,
      errors,
      files: storage.listFiles(),
      tags: storage.getTags(),
    };
  });

  ipcMain.handle('files:open', async (_ev, { fullPath }) => {
    if (!fullPath || !fs.existsSync(fullPath)) return { ok: false, error: '文件不存在' };
    const err = await shell.openPath(fullPath);
    return err ? { ok: false, error: err } : { ok: true };
  });

  ipcMain.handle('files:reveal', (_ev, { fullPath }) => {
    if (!fullPath || !fs.existsSync(fullPath)) return { ok: false, error: '路径不存在' };
    shell.showItemInFolder(fullPath);
    return { ok: true };
  });

  ipcMain.handle('files:open-storage-dir', () => {
    storage.ensureStorageDir();
    return shell.openPath(storage.getSettings().storageDir);
  });

  const ALLOWED_EXTERNAL_URLS = new Set([
    'https://ifdian.net/a/tuckin',
    'https://github.com/Rain0916/tuck-in',
  ]);
  ipcMain.handle('app:open-external', async (_ev, rawUrl) => {
    const url = String(rawUrl || '').trim();
    if (!ALLOWED_EXTERNAL_URLS.has(url)) return { ok: false, error: 'URL not allowed' };
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('files:trash', async (_ev, { fullPath }) => {
    if (!fullPath || !fs.existsSync(fullPath)) return { ok: false, error: '文件不存在' };
    try {
      await shell.trashItem(fullPath);
      return { ok: true, files: storage.listFiles() };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('files:trash-batch', async (_ev, { fullPaths }) => {
    const list = Array.isArray(fullPaths) ? fullPaths : [];
    let trashedCount = 0;
    const errors = [];
    for (const fp of list) {
      if (!fp || !fs.existsSync(fp)) continue;
      try {
        await shell.trashItem(fp);
        trashedCount++;
      } catch (err) {
        errors.push({ path: fp, error: err?.message || String(err) });
      }
    }
    return { ok: trashedCount > 0, trashedCount, errors, files: storage.listFiles(), tags: storage.getTags() };
  });

  ipcMain.handle('files:copy-path', (_ev, { fullPath }) => {
    clipboard.writeText(String(fullPath || ''));
    return { ok: true };
  });

  ipcMain.handle('desktop:scan', () => {
    const scan = storage.scanDesktopFiles();
    if (process.platform === 'win32' && !scan.isSameAsVault) {
      for (const sysDef of Object.values(SYSTEM_DESKTOP_ICONS)) {
        if (isWinSystemIconVisible(sysDef.guid)) {
          scan.items.unshift({
            fullPath: sysDef.key,
            name: sysDef.name,
            isDirectory: false,
            isSystemIcon: true,
            isPublicDesktop: false,
            category: 'app',
            categoryLabel: '系统图标',
            ext: 'SYS',
            size: 0,
            mtimeMs: Date.now(),
          });
        }
      }
    }
    return scan;
  });

  ipcMain.handle('desktop:organize', async (_ev, payload) => {
    const allPaths = Array.isArray(payload?.filePaths) ? payload.filePaths : [];
    const sysKeys = allPaths.filter(p => Boolean(SYSTEM_DESKTOP_ICONS[p]));
    const normalPaths = allPaths.filter(p => !SYSTEM_DESKTOP_ICONS[p]);

    let sysMovedCount = 0;
    if (process.platform === 'win32' && sysKeys.length) {
      const targetTag = payload?.mode === 'single' ? (payload?.targetTagId || 'tag_indigo') : 'tag_indigo';
      const explorerExe = path.join(process.env.WINDIR || 'C:\\Windows', 'explorer.exe');
      for (const sysKey of sysKeys) {
        const def = SYSTEM_DESKTOP_ICONS[sysKey];
        const destLnk = storage.getTargetPathForSystemIcon(sysKey, targetTag);
        if (!def || !destLnk) continue;
        try {
          const ok = shell.writeShortcutLink(destLnk, 'create', {
            target: explorerExe,
            args: def.args,
            description: def.name,
          });
          if (ok && fs.existsSync(destLnk)) {
            storage.registerSystemIconShortcut(sysKey, targetTag, destLnk);
            setWinSystemIconHidden(def.guid, true);
            sysMovedCount++;
          }
        } catch (err) {
          console.error('[DeskTag] create system icon shortcut failed:', err);
        }
      }
    }

    const res = normalPaths.length
      ? await storage.organizeDesktopFilesAsync({ ...payload, filePaths: normalPaths })
      : { ok: true, movedCount: 0, errors: [], pendingAdminRemovals: [] };
    res.movedCount = (res.movedCount || 0) + sysMovedCount;

    // Item 6: Do NOT auto-trigger UAC permanent delete! Return verified pendingAdminRemovals so the
    // UI explicitly shows the copied Public Desktop items and asks user confirmation before UAC Recycle Bin removal.
    return {
      ...res,
      uacCanceled: false,
      publicRemovedCount: 0,
      files: storage.listFiles(),
      tags: storage.getTags(),
    };
  });

  ipcMain.handle('desktop:confirm-public-cleanup', async (_ev, { items }) => {
    const elev = await elevateRemovePublicDesktopFiles(Array.isArray(items) ? items : []);
    return {
      ...elev,
      ok: !elev.canceled && elev.failedPaths.length === 0 && elev.skippedChanged.length === 0,
      files: storage.listFiles(),
      tags: storage.getTags(),
    };
  });

  ipcMain.handle('files:list-pending-recoveries', () => {
    return { ok: true, recoveries: storage.listPendingMoveRecoveries() };
  });

  ipcMain.handle('files:retry-pending-recovery', async (_ev, { opId, mode }) => {
    const res = await storage.retryPendingMoveRecoveryAsync(opId, { mode: mode || 'commit-new' });
    return {
      ...res,
      files: storage.listFiles(),
      tags: storage.getTags(),
      recoveries: storage.listPendingMoveRecoveries(),
    };
  });

  ipcMain.handle('files:dismiss-pending-recovery', (_ev, { opId }) => {
    storage.dismissPendingMoveRecovery(opId);
    return { ok: true, recoveries: storage.listPendingMoveRecoveries() };
  });

  // Windows native PE icon extractor fallback (handles modern PNG-compressed / high-DPI .exe icons
  // where Electron's app.getFileIcon returns the generic white-blue Windows executable icon).
  let genericExeIconPngBuf = undefined;
  async function getGenericExeIconPng() {
    if (genericExeIconPngBuf !== undefined) return genericExeIconPngBuf;
    if (process.platform !== 'win32' || typeof app.getFileIcon !== 'function') {
      genericExeIconPngBuf = null;
      return null;
    }
    try {
      const rundll = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'rundll32.exe');
      if (fs.existsSync(rundll)) {
        const ic = await app.getFileIcon(rundll, { size: 'large' });
        if (ic && !ic.isEmpty()) {
          genericExeIconPngBuf = ic.toPNG();
          return genericExeIconPngBuf;
        }
      }
    } catch {}
    genericExeIconPngBuf = null;
    return null;
  }

  const iconCacheDir = path.join(app.getPath('userData'), 'icon-cache');
  const winIconBatchQueue = [];
  let winIconBatchTimer = null;

  function flushWinIconBatch() {
    winIconBatchTimer = null;
    if (!winIconBatchQueue.length) return;
    const batch = winIconBatchQueue.splice(0, 32);
    if (winIconBatchQueue.length) {
      winIconBatchTimer = setTimeout(flushWinIconBatch, 20);
    }

    // Deduplicate concurrent requests for the same outFile
    const uniqueItems = [];
    const waitersByOut = new Map();
    for (const item of batch) {
      if (!waitersByOut.has(item.outFile)) {
        waitersByOut.set(item.outFile, []);
        uniqueItems.push({ path: item.targetPath, index: item.iconIndex || 0, outFile: item.outFile });
      }
      waitersByOut.get(item.outFile).push(item.resolve);
    }

    try {
      fs.mkdirSync(iconCacheDir, { recursive: true });
    } catch {}

    const manifestPath = path.join(os.tmpdir(), `tuckin-icons-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
    try {
      fs.writeFileSync(manifestPath, JSON.stringify(uniqueItems), 'utf8');
    } catch {
      for (const resolvers of waitersByOut.values()) {
        for (const r of resolvers) r(null);
      }
      return;
    }

    const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$code = @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

public static class TuckInIconExtractor {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int PrivateExtractIcons(
        string lpszFile, int nIconIndex, int cxIcon, int cyIcon,
        IntPtr[] phicon, int[] piconid, int nIcons, int flags);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool DestroyIcon(IntPtr hIcon);

    public static bool ExtractToPng(string filePath, int iconIndex, string outFile) {
        if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath)) return false;
        IntPtr[] hIcons = new IntPtr[1];
        int[] ids = new int[1];
        int count = PrivateExtractIcons(filePath, iconIndex, 128, 128, hIcons, ids, 1, 0);
        if (count > 0 && hIcons[0] != IntPtr.Zero) {
            try {
                using (Icon ic = Icon.FromHandle(hIcons[0]))
                using (Bitmap bmp = ic.ToBitmap()) {
                    bmp.Save(outFile, ImageFormat.Png);
                    return true;
                }
            } finally {
                DestroyIcon(hIcons[0]);
            }
        }
        try {
            using (Icon ic = Icon.ExtractAssociatedIcon(filePath)) {
                if (ic == null) return false;
                using (Bitmap bmp = ic.ToBitmap()) {
                    bmp.Save(outFile, ImageFormat.Png);
                    return true;
                }
            }
        } catch {
            return false;
        }
    }
}
'@
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Drawing
$raw = [System.IO.File]::ReadAllText('${manifestPath.replace(/'/g, "''")}', [System.Text.Encoding]::UTF8)
$items = $raw | ConvertFrom-Json
if ($items -isnot [System.Array]) { $items = @($items) }
foreach ($it in $items) {
    [void][TuckInIconExtractor]::ExtractToPng([string]$it.path, [int]$it.index, [string]$it.outFile)
}
`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ], {
      windowsHide: true,
      stdio: 'ignore',
    });

    let settled = false;
    const finishAll = () => {
      if (settled) return;
      settled = true;
      try { fs.unlinkSync(manifestPath); } catch {}
      for (const [outFile, resolvers] of waitersByOut.entries()) {
        let dataUrl = null;
        try {
          if (fs.existsSync(outFile)) {
            const buf = fs.readFileSync(outFile);
            if (buf && buf.length > 64) {
              dataUrl = `data:image/png;base64,${buf.toString('base64')}`;
            }
          }
        } catch {}
        for (const r of resolvers) r(dataUrl);
      }
    };

    const killTimer = setTimeout(() => {
      try { child.kill(); } catch {}
      finishAll();
    }, 8000);

    child.on('error', () => {
      clearTimeout(killTimer);
      finishAll();
    });
    child.on('exit', () => {
      clearTimeout(killTimer);
      finishAll();
    });
  }

  function extractWinNativeIconDataUrl(targetPath, iconIndex = 0) {
    if (process.platform !== 'win32' || !targetPath) return Promise.resolve(null);
    let st;
    try { st = fs.statSync(targetPath); } catch { return Promise.resolve(null); }
    const hash = crypto
      .createHash('md5')
      .update(`${targetPath.toLowerCase()}|${iconIndex || 0}|${st.size}|${Math.floor(st.mtimeMs)}`)
      .digest('hex');
    const outFile = path.join(iconCacheDir, `${hash}.png`);
    try {
      if (fs.existsSync(outFile)) {
        const buf = fs.readFileSync(outFile);
        if (buf && buf.length > 64) {
          return Promise.resolve(`data:image/png;base64,${buf.toString('base64')}`);
        }
      }
    } catch {}
    return new Promise(resolve => {
      winIconBatchQueue.push({ targetPath, iconIndex: iconIndex || 0, outFile, resolve });
      if (!winIconBatchTimer) {
        winIconBatchTimer = setTimeout(flushWinIconBatch, 40);
      }
    });
  }

  ipcMain.handle('files:thumbnail', async (_ev, { fullPath, mtimeMs, category }) => {
    if (!fullPath || !fs.existsSync(fullPath)) return null;
    const cacheKey = `${fullPath}|${mtimeMs || 0}`;
    const cached = getThumbCached(cacheKey);
    if (cached !== undefined) return cached;

    try {
      const ext = path.extname(fullPath).toLowerCase();

      // App shortcuts & executables: resolve real .lnk target / .url IconFile so Windows shows genuine colorful app icons!
      if (category === 'app') {
        const baseLower = path.basename(fullPath).toLowerCase();
        if (baseLower === '此电脑.lnk' || baseLower.startsWith('此电脑 (')) {
          const url = makeSystemIconSvgDataUrl('__sys_thispc__');
          setThumbCached(cacheKey, url);
          return url;
        }
        if (baseLower === '回收站.lnk' || baseLower.startsWith('回收站 (')) {
          const url = makeSystemIconSvgDataUrl('__sys_recyclebin__');
          setThumbCached(cacheKey, url);
          return url;
        }

        const tryLoadIconPath = async (candidatePath, iconIndex = 0) => {
          const expanded = expandWinEnv(candidatePath || '').trim().replace(/^"|"$/g, '');
          if (!expanded || !fs.existsSync(expanded)) return null;
          const cExt = path.extname(expanded).toLowerCase();
          if (['.ico', '.png', '.bmp', '.jpg', '.jpeg'].includes(cExt)) {
            const img = nativeImage.createFromPath(expanded);
            if (img && !img.isEmpty()) return img.toDataURL();
          }
          const isWinPeBinary = process.platform === 'win32' && ['.exe', '.dll', '.scr', '.cpl'].includes(cExt);
          let fallbackDataUrl = null;
          if (typeof app.getFileIcon === 'function' && !(isWinPeBinary && iconIndex > 0)) {
            try {
              const icon = await app.getFileIcon(expanded, { size: 'large' });
              if (icon && !icon.isEmpty()) {
                if (isWinPeBinary && path.basename(expanded).toLowerCase() !== 'rundll32.exe') {
                  const genericBuf = await getGenericExeIconPng();
                  const curBuf = icon.toPNG();
                  if (genericBuf && curBuf.equals(genericBuf)) {
                    fallbackDataUrl = `data:image/png;base64,${curBuf.toString('base64')}`;
                  } else {
                    return `data:image/png;base64,${curBuf.toString('base64')}`;
                  }
                } else {
                  return icon.toDataURL();
                }
              }
            } catch {}
          }
          if (isWinPeBinary) {
            const nativeUrl = await extractWinNativeIconDataUrl(expanded, iconIndex || 0);
            if (nativeUrl) return nativeUrl;
          }
          return fallbackDataUrl;
        };

        // 1. Windows .lnk shortcut -> prefer explicit .ico/.png, then real target .exe (skip Windows\Installer stub icons first!)
        if (process.platform === 'win32' && ext === '.lnk' && typeof shell.readShortcutLink === 'function') {
          try {
            const linkInfo = shell.readShortcutLink(fullPath);
            const iconExt = linkInfo?.icon ? path.extname(linkInfo.icon).toLowerCase() : '';
            const iconIdx = Number(linkInfo?.iconIndex) || 0;
            if (linkInfo?.icon && ['.ico', '.png', '.bmp'].includes(iconExt)) {
              const u = await tryLoadIconPath(linkInfo.icon, iconIdx);
              if (u) { setThumbCached(cacheKey, u); return u; }
            }
            if (linkInfo?.target) {
              const u = await tryLoadIconPath(linkInfo.target, 0);
              if (u) { setThumbCached(cacheKey, u); return u; }
            }
            if (linkInfo?.icon) {
              const u = await tryLoadIconPath(linkInfo.icon, iconIdx);
              if (u) { setThumbCached(cacheKey, u); return u; }
            }
          } catch {}
        }

        // 2. Windows .url internet/Steam shortcut -> parse IconFile=...
        if (ext === '.url') {
          try {
            const txt = fs.readFileSync(fullPath, 'utf8');
            const m = /^IconFile=(.+)$/im.exec(txt);
            if (m && m[1]) {
              const u = await tryLoadIconPath(m[1].trim());
              if (u) { setThumbCached(cacheKey, u); return u; }
            }
          } catch {}
        }

        // 3. Direct executable / macOS .app / fallback
        const directUrl = await tryLoadIconPath(fullPath);
        if (directUrl) {
          setThumbCached(cacheKey, directUrl);
          return directUrl;
        }
      }

      // Adobe Photoshop (.psd / .psb): instant embedded 8BIM JPEG thumbnail or composite preview
      if (ext === '.psd' || ext === '.psb') {
        const psd = extractPsdPreview(fullPath, false);
        if (psd && psd.dataUrl) {
          setThumbCached(cacheKey, psd.dataUrl);
          return psd.dataUrl;
        }
      }

      // Small SVG files: direct data URL
      if (ext === '.svg') {
        const st = fs.statSync(fullPath);
        if (st.size <= 220 * 1024) {
          const b64 = fs.readFileSync(fullPath).toString('base64');
          const url = `data:image/svg+xml;base64,${b64}`;
          setThumbCached(cacheKey, url);
          return url;
        }
      }

      // Try native OS thumbnail first (works on both Windows WIC/Shell & macOS QuickLook!)
      if (typeof nativeImage.createThumbnailFromPath === 'function') {
        try {
          const thumb = await nativeImage.createThumbnailFromPath(fullPath, { width: 320, height: 180 });
          if (thumb && !thumb.isEmpty()) {
            const url = thumb.toDataURL();
            setThumbCached(cacheKey, url);
            return url;
          }
        } catch {
          // Fall back below for images
        }
      }

      // Direct image fallback for common raster formats
      if (category === 'image' && ext !== '.heic' && ext !== '.tif' && ext !== '.tiff') {
        const st = fs.statSync(fullPath);
        if (st.size <= 15 * 1024 * 1024) {
          const img = nativeImage.createFromPath(fullPath);
          if (img && !img.isEmpty()) {
            const sz = img.getSize();
            const resized = sz.width > 340 ? img.resize({ width: 340, quality: 'good' }) : img;
            const url = resized.toDataURL();
            setThumbCached(cacheKey, url);
            return url;
          }
        }
      }
    } catch {
      // Ignore thumbnail errors
    }

    setThumbCached(cacheKey, null);
    return null;
  });

  ipcMain.handle('files:card-preview', (_ev, { fullPath, isDirectory }) => {
    return getCardPreviewInfo(fullPath, !!isDirectory);
  });

  ipcMain.handle('files:quicklook', async (_ev, { fullPath, isDirectory }) => {
    return await getQuickLookData(fullPath, !!isDirectory);
  });

  // Native OS file drag-out (CF_HDROP on Windows / NSFilenamesPboardType on macOS)
  // Allows dragging real files directly into WeChat, Desktop, AE, PR, Explorer, Finder, browsers,
  // while ALSO supporting in-app drop onto another card or left tag row!
  ipcMain.on('files:start-drag', (ev, payload) => {
    const rawList = Array.isArray(payload?.fullPaths) && payload.fullPaths.length
      ? payload.fullPaths
      : (typeof payload === 'string' ? [payload] : (payload?.fullPath ? [payload.fullPath] : []));
    const hideWhileDragging = !!(payload && payload.hideWhileDragging);
    const resolvedPaths = [...new Set(rawList.filter(Boolean).map(p => path.resolve(String(p))))].filter(p => fs.existsSync(p));
    if (!resolvedPaths.length) return;

    const firstPath = resolvedPaths[0];
    let icon = nativeImage.createFromPath(DRAG_ICON_PATH);
    try {
      const ext = path.extname(firstPath).toLowerCase();
      if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(ext)) {
        const preview = nativeImage.createFromPath(firstPath);
        if (preview && !preview.isEmpty()) {
          icon = preview.resize({ width: 48, height: 48, quality: 'good' });
        }
      }
    } catch {}

    isNativeDragging = true;
    hideOverlayDuringDrag = hideWhileDragging;
    if (hideWhileDragging) {
      setIgnoreMouse(true);
      notifyRenderer('overlay:drag-ghost', true);
    }

    try {
      const dragItem = resolvedPaths.length > 1
        ? { files: resolvedPaths, icon }
        : { file: firstPath, icon };
      ev.sender.startDrag(dragItem);
    } catch (err) {
      console.error('[DeskTag] startDrag failed:', err);
    } finally {
      isNativeDragging = false;
      if (hideOverlayDuringDrag) {
        hideOverlayDuringDrag = false;
        notifyRenderer('overlay:drag-ghost', false);
      }
      notifyRenderer('files:drag-ended', { fullPath: firstPath, fullPaths: resolvedPaths });
    }
  });

  ipcMain.on('overlay:set-hit-rects', (_ev, payload) => {
    hitRects = Array.isArray(payload?.rects) ? payload.rects : [];
    lockOpen = !!payload?.lockOpen;
    hasBlockingModal = !!payload?.hasModal;
  });

  ipcMain.on('overlay:close', () => {
    closeOverlay(true);
  });

  ipcMain.on('overlay:focus', () => {
    if (overlayWin && !overlayWin.isDestroyed()) {
      overlayWin.focus();
    }
  });

  // Freely draggable edge-hint strip (tracks cursor smoothly along Left / Right / Top screen edges!)
  ipcMain.on('edge-hint:drag-start', () => {
    if (!overlayWin || overlayWin.isDestroyed() || !storage) return;
    if (hideWindowTimer) { clearTimeout(hideWindowTimer); hideWindowTimer = 0; }
    if (edgeHintDragTimer) { clearInterval(edgeHintDragTimer); edgeHintDragTimer = null; }

    isDraggingEdgeHint = true;
    const s = storage.getSettings();
    const initEdge = s.dockEdge || 'left';
    const initRatio = Number.isFinite(Number(s.edgeHintOffsetRatio))
      ? Math.max(0.05, Math.min(0.95, Number(s.edgeHintOffsetRatio)))
      : 0.5;
    let startPt = null;
    try { startPt = screen.getCursorScreenPoint(); } catch {}
    const initDisplay = getTargetDisplay(startPt);
    activeDisplayId = initDisplay.id;
    const initCenter = getEdgeHintCenter(initDisplay, { dockEdge: initEdge, edgeHintOffsetRatio: initRatio });
    const grabOffsetX = (startPt && initEdge === 'top')
      ? Math.max(-48, Math.min(48, startPt.x - initCenter.cx))
      : 0;
    const grabOffsetY = (startPt && initEdge !== 'top')
      ? Math.max(-46, Math.min(46, startPt.y - initCenter.cy))
      : 0;

    edgeHintDragState = {
      edge: initEdge,
      ratio: initRatio,
      displayId: initDisplay.id,
      initEdge,
      initRatio,
      initDisplayId: initDisplay.id,
      startX: startPt ? startPt.x : initCenter.cx,
      startY: startPt ? startPt.y : initCenter.cy,
      grabOffsetX,
      grabOffsetY,
      moved: false,
    };

    // Close sidebar panel cleanly while keeping full-screen transparent drag canvas active on the active display
    syncWindowBoundsToDisplay(initDisplay, false);
    if (isOpen) {
      isOpen = false;
      hitRects = [];
      notifyRenderer('overlay:state', { open: false, pinned: s.pinned });
    }
    setIgnoreMouse(false, true);
    notifyRenderer('edge-hint:dragging', { active: true, dockEdge: initEdge, ratio: initRatio });

    edgeHintDragTimer = setInterval(() => {
      if (!isDraggingEdgeHint || !overlayWin || overlayWin.isDestroyed() || !overlayWin.isVisible()) {
        finishEdgeHintDrag({ commit: false });
        return;
      }
      try {
        const pt = screen.getCursorScreenPoint();
        const prevEdge = edgeHintDragState.edge;
        const prevRatio = edgeHintDragState.ratio;
        sampleEdgeHintDragPoint(edgeHintDragState, pt);
        if (edgeHintDragState.moved && (edgeHintDragState.edge !== prevEdge || Math.abs(edgeHintDragState.ratio - prevRatio) > 0.0001)) {
          notifyRenderer('edge-hint:dragging', {
            active: true,
            dockEdge: edgeHintDragState.edge,
            ratio: edgeHintDragState.ratio,
          });
        }
      } catch {}
    }, 16);
  });

  ipcMain.on('edge-hint:drag-end', () => {
    finishEdgeHintDrag({ commit: true });
  });

  ipcMain.on('edge-hint:drag-cancel', () => {
    finishEdgeHintDrag({ commit: false });
  });
}

app.on('second-instance', () => {
  openOverlay(null, { focus: true });
});

function migrateLegacyUserData(targetUserDataDir) {
  try {
    const targetStore = path.join(targetUserDataDir, 'desktag-store.json');
    if (fs.existsSync(targetStore)) return;
    const appDataRoot = app.getPath('appData');
    const legacyDirs = ['桌面收纳', 'desktag-organizer'];
    for (const legacyName of legacyDirs) {
      const legacyDir = path.join(appDataRoot, legacyName);
      if (path.resolve(legacyDir) === path.resolve(targetUserDataDir)) continue;
      const legacyStore = path.join(legacyDir, 'desktag-store.json');
      if (fs.existsSync(legacyStore)) {
        fs.mkdirSync(targetUserDataDir, { recursive: true });
        fs.copyFileSync(legacyStore, targetStore);
        const legacyBak = legacyStore + '.bak';
        if (fs.existsSync(legacyBak)) {
          try { fs.copyFileSync(legacyBak, targetStore + '.bak'); } catch {}
        }
        break;
      }
    }
  } catch (err) {
    console.warn('[Tuck In] legacy userData migration skipped:', err?.message || err);
  }
}

function getReminderLabels() {
  const s = storage ? storage.getSettings() : {};
  const lang = resolveLanguage(s.language, app.getLocale());
  const tr = (k, vars) => translate(lang, k, vars);
  return {
    title: tr('remTitle'),
    done: tr('remDone'),
    snooze: tr('remSnooze'),
    openCal: tr('remOpenCal'),
    testText: tr('remTestText'),
    more: tr('remMoreCount'),
  };
}

function positionReminderWindow() {
  if (!reminderWin || reminderWin.isDestroyed()) return;
  const W = 384;
  const H = 164;
  const disp = screen.getPrimaryDisplay();
  const wa = disp.workArea || disp.bounds;
  const x = Math.round(wa.x + wa.width - W - 14);
  const y = Math.round(wa.y + wa.height - H - 14);
  reminderWin.setResizable(true);
  reminderWin.setBounds({ x, y, width: W, height: H }, false);
  reminderWin.setResizable(false);
}

function closeReminderPopup() {
  currentReminder = null;
  if (reminderWin && !reminderWin.isDestroyed()) {
    try { reminderWin.hide(); } catch {}
  }
}

function deliverReminderToWindow(item) {
  if (!item || isQuitting) return;
  currentReminder = item;
  const payload = {
    ...item,
    remainingCount: reminderQueue.length,
    labels: item.labels ? { ...getReminderLabels(), ...item.labels } : getReminderLabels(),
    playSound: item.playSound !== false,
  };

  if (!reminderWin || reminderWin.isDestroyed()) {
    reminderWinReady = false;
    const W = 384;
    const H = 164;
    const disp = screen.getPrimaryDisplay();
    const wa = disp.workArea || disp.bounds;
    const x = Math.round(wa.x + wa.width - W - 14);
    const y = Math.round(wa.y + wa.height - H - 14);

    reminderWin = new BrowserWindow({
      width: W,
      height: H,
      x,
      y,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'reminder-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    reminderWin.setAlwaysOnTop(true, 'screen-saver');
    reminderWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    reminderWin.on('closed', () => {
      reminderWin = null;
      reminderWinReady = false;
      currentReminder = null;
    });
    reminderWin.webContents.once('did-finish-load', () => {
      reminderWinReady = true;
      if (!reminderWin || reminderWin.isDestroyed() || !currentReminder) return;
      positionReminderWindow();
      reminderWin.webContents.send('reminder:data', {
        ...currentReminder,
        remainingCount: reminderQueue.length,
        labels: currentReminder.labels ? { ...getReminderLabels(), ...currentReminder.labels } : getReminderLabels(),
        playSound: currentReminder.playSound !== false,
      });
      reminderWin.showInactive();
    });
    reminderWin.loadFile(path.join(__dirname, 'renderer', 'reminder.html'));
    return;
  }

  positionReminderWindow();
  reminderWin.setAlwaysOnTop(true, 'screen-saver');
  if (reminderWinReady) {
    reminderWin.webContents.send('reminder:data', payload);
    reminderWin.showInactive();
  }
}

function advanceOrCloseReminder() {
  if (reminderQueue.length > 0) {
    const next = reminderQueue.shift();
    deliverReminderToWindow(next);
  } else {
    closeReminderPopup();
  }
}

function enqueueReminder(item, opts = {}) {
  if (!item || isQuitting) return;
  // Secondary backup: silent Windows system toast (sound is played cleanly by Tuck In popup)
  if (!opts.skipOsToast) {
    try {
      if (Notification && Notification.isSupported()) {
        const n = new Notification({
          title: `Tuck In · ${item.remindTime || ''}`,
          body: item.text || '',
          icon: path.join(ASSETS_DIR, 'app-icon.png'),
          silent: true,
        });
        n.on('click', () => {
          advanceOrCloseReminder();
          openOverlay(null, { focus: true, openModal: 'calendar' });
        });
        n.show();
      }
    } catch {}
  }

  if (currentReminder && reminderWin && !reminderWin.isDestroyed() && reminderWin.isVisible()) {
    // Replace if test button clicked repeatedly or updated public-desktop cleanup batch
    if ((item.isTest && currentReminder.isTest) || (item.kind === 'public-desktop' && currentReminder.kind === 'public-desktop')) {
      deliverReminderToWindow(item);
      return;
    }
    reminderQueue.push(item);
    if (reminderWinReady) {
      reminderWin.webContents.send('reminder:data', {
        ...currentReminder,
        remainingCount: reminderQueue.length,
        labels: getReminderLabels(),
        playSound: false,
      });
    }
    return;
  }
  deliverReminderToWindow(item);
}

function checkDueCalendarReminders() {
  if (isQuitting || !storage) return;
  const s = storage.getSettings();
  if (s.enableCalendar === false) return;
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const nowHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const dueList = storage.consumeDueReminders(dateStr, nowHHMM);
  if (!dueList.length) return;
  for (const item of dueList) {
    enqueueReminder(item);
  }
  notifyRenderer('calendar:updated', storage.getCalendarTodos());
}

app.whenReady().then(() => {
  if (process.platform === 'darwin' && app.dock) {
    app.dock.hide();
  }
  Menu.setApplicationMenu(null);
  const userDataDir = app.getPath('userData');
  migrateLegacyUserData(userDataDir);
  storage = new DeskTagStorage(userDataDir, app.getPath('desktop'));
  websiteStore = new WebsiteStore(userDataDir);
  screenGuard = new ScreenGuard();
  globalSearch = new GlobalSearchEngine(userDataDir, {
    getPriorityRoots: () => {
      const roots = [];
      if (storage) {
        const s = storage.getSettings();
        if (s.storageDir) roots.push(s.storageDir);
        for (const lf of storage.getLinkedFolders()) {
          if (lf?.dirPath) roots.push(lf.dirPath);
        }
      }
      return roots;
    },
    getVaultFiles: () => (storage ? storage.listFiles() : []),
    onStatusChange: st => {
      const now = Date.now();
      if (!st.indexing || now - lastSearchStatusEmit >= 750) {
        lastSearchStatusEmit = now;
        notifyRenderer('search:status', st);
      }
    },
  });

  // Register secure local media streaming protocol with HTTP 206 Range support
  protocol.handle('desktag-media', req => {
    try {
      const u = new URL(req.url);
      if (u.pathname === '/webicon') {
        const key = String(u.searchParams.get('key') || '').trim();
        const iconPath = websiteStore ? websiteStore.getIconFilePath(key) : null;
        if (!iconPath) return new Response('Not found', { status: 404 });
        const data = fs.readFileSync(iconPath);
        return new Response(data, {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Content-Length': String(data.length),
            'Cache-Control': 'public, max-age=31536000, immutable',
          },
        });
      }
      const absParam = decodeURIComponent(u.searchParams.get('abs') || '');
      const rel = decodeURIComponent(u.searchParams.get('rel') || '');
      const linkId = u.searchParams.get('linkId') || '';
      let target = '';
      if (absParam) {
        const resolvedAbs = path.resolve(absParam);
        if (!allowedSearchMediaPaths.has(resolvedAbs.toLowerCase())) {
          return new Response('Forbidden', { status: 403 });
        }
        target = resolvedAbs;
      } else {
        if (!rel || !storage) return new Response('Not found', { status: 404 });
        let root;
        if (linkId) {
          const lf = storage.getLinkedFolderById(linkId);
          if (!lf || !lf.dirPath) return new Response('Forbidden', { status: 403 });
          root = path.resolve(lf.dirPath);
        } else {
          root = path.resolve(storage.getSettings().storageDir);
        }
        target = path.resolve(root, ...rel.split('/'));
        // Strict jail check: only serve files inside current storageDir or user-mapped linkedFolder
        const relCheck = path.relative(root, target);
        if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          return new Response('Forbidden', { status: 403 });
        }
      }
      if (!fs.existsSync(target)) return new Response('Not found', { status: 404 });
      const stat = fs.statSync(target);
      if (!stat.isFile()) return new Response('Not a file', { status: 400 });

      const mime = getMimeType(target);
      const total = stat.size;
      const rangeHeader = req.headers.get('range');

      if (rangeHeader) {
        const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
        if (match) {
          const start = match[1] ? parseInt(match[1], 10) : 0;
          const end = match[2] ? Math.min(total - 1, parseInt(match[2], 10)) : total - 1;
          if (start >= total || start > end) {
            return new Response(null, {
              status: 416,
              headers: { 'Content-Range': `bytes */${total}` },
            });
          }
          const chunkSize = end - start + 1;
          const nodeStream = fs.createReadStream(target, { start, end });
          return new Response(Readable.toWeb(nodeStream), {
            status: 206,
            headers: {
              'Content-Type': mime,
              'Content-Length': String(chunkSize),
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Accept-Ranges': 'bytes',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'no-store',
            },
          });
        }
      }

      const nodeStream = fs.createReadStream(target);
      return new Response(Readable.toWeb(nodeStream), {
        status: 200,
        headers: {
          'Content-Type': mime,
          'Content-Length': String(total),
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        },
      });
    } catch {
      return new Response('Error', { status: 500 });
    }
  });

  registerIpc();
  createOverlayWindow();
  createTray();
  setupFileWatcher();
  setupLinkedFolderWatchers();
  setupDesktopAutoWatcher();
  applySystemIntegration();
  startCursorPolling();

  // Full-disk search index is now lazy-loaded on search box focus/query (~0.27s from SSD) and auto-unloaded after 90s idle
  // to keep background RAM minimal! Real-time fs.watch watchers are already active via GlobalSearchEngine constructor.

  // Lightweight background timer for scheduled calendar todo reminders
  if (reminderTimer) clearInterval(reminderTimer);
  setTimeout(checkDueCalendarReminders, 3000);
  reminderTimer = setInterval(checkDueCalendarReminders, 10000);

  const handleDisplayTopologyChange = () => {
    if (isDraggingEdgeHint) {
      finishEdgeHintDrag({ commit: false });
      return;
    }
    if (overlayWin && !overlayWin.isDestroyed()) {
      syncWindowBoundsToDisplay(getTargetDisplay(null), !isOpen);
    }
    positionReminderWindow();
  };
  screen.on('display-metrics-changed', handleDisplayTopologyChange);
  screen.on('display-removed', handleDisplayTopologyChange);
  screen.on('display-added', handleDisplayTopologyChange);
});

app.on('will-quit', () => {
  isQuitting = true;
  if (idleMainMemTimer) clearTimeout(idleMainMemTimer);
  if (cursorTimer) clearInterval(cursorTimer);
  if (reminderTimer) clearInterval(reminderTimer);
  if (edgeHintDragTimer) clearInterval(edgeHintDragTimer);
  if (reminderWin && !reminderWin.isDestroyed()) {
    try { reminderWin.destroy(); } catch {}
    reminderWin = null;
  }
  if (fsWatcher) {
    try { fsWatcher.close(); } catch {}
  }
  stopLinkedFolderWatchers();
  stopDesktopAutoWatcher();
  if (globalSearch) globalSearch.dispose();
  if (screenGuard) screenGuard.dispose();
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  // Keep alive as a tray/menu bar utility unless explicitly quitting
  if (isQuitting) app.quit();
});
