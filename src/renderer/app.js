'use strict';

(() => {
  const api = window.deskTag;
  if (!api) return;
  const I18N = window.TuckInI18n || {
    resolveLanguage: () => 'zh-CN',
    translate: (_l, k) => k,
    translateTagName: (_l, tg) => tg?.name || '',
  };

  function getLang() {
    return I18N.resolveLanguage(state.settings?.language || 'auto', navigator.language || 'zh-CN');
  }

  function t(key, vars = null) {
    return I18N.translate(getLang(), key, vars);
  }

  function tm(key, vars = null) {
    return typeof I18N.formatMoveText === 'function'
      ? I18N.formatMoveText(getLang(), key, vars)
      : t(key, vars);
  }

  function tRecErr(errorCode) {
    return typeof I18N.formatRecoveryError === 'function'
      ? I18N.formatRecoveryError(getLang(), errorCode)
      : t('mvRestorePartialToast');
  }

  function tPubResult(stats) {
    return typeof I18N.formatPublicCleanupResult === 'function'
      ? I18N.formatPublicCleanupResult(getLang(), stats)
      : t('mvPubZeroRecycled');
  }

  function tagLabel(tag) {
    return I18N.translateTagName(getLang(), tag);
  }

  function applyLanguageUI() {
    const lang = getLang();
    document.documentElement.lang = lang;
    document.querySelectorAll('[data-i18n]').forEach(el => {
      const key = el.dataset.i18n;
      if (key) el.textContent = I18N.translate(lang, key);
    });
    document.querySelectorAll('[data-i18n-ph]').forEach(el => {
      const key = el.dataset.i18nPh;
      if (key) el.placeholder = I18N.translate(lang, key);
    });
    const pillEl = document.getElementById('edgeHintPill');
    if (pillEl) pillEl.title = I18N.translate(lang, 'edgeHintDragTitle');
    if (Array.isArray(state?.pendingRecoveries) && state.pendingRecoveries.length) {
      renderPendingRecoveriesBanner();
    }
  }

  const state = {
    open: false,
    hasPointerMovedSinceOpen: false,
    openPointerOrigin: null,
    pendingHoverAction: null,
    settings: null,
    tags: [],
    files: [],
    linkedFolders: [],
    linkedFilesCache: new Map(), // linkId -> { subRel, currentDir, files, missing, error }
    linkedSubRelById: {},
    linkedFetchSeq: 0,
    calendarTodos: {}, // { 'YYYY-MM-DD': [{ id, text, done, remindTime, notified, createdAt }] }
    websites: { folders: [], items: [], totalCount: 0 },
    webActiveFolderId: null,
    webSearchQuery: '',
    calViewYear: new Date().getFullYear(),
    calViewMonth: new Date().getMonth() + 1, // 1..12
    calSelectedDate: '', // 'YYYY-MM-DD'
    activeTagId: null, // '__all__' | '__untagged__' | '__calendar__' | '__search__' | '__link__:<id>' | tag.id | null
    searchQuery: '',
    globalSearchFilter: 'all',
    globalSearchItems: [],
    globalSearchTotal: 0,
    globalSearchElapsedMs: 0,
    globalSearchSelectedIdx: 0,
    globalSearchReqSeq: 0,
    globalSearchStatus: { indexing: false, totalCount: 0, drives: [] },
    prevActiveViewBeforeSearch: null,
    sortBy: 'custom', // 'custom' | 'name' | 'time' | 'size' | 'category'
    sortAsc: true,
    inlineEditing: false,
    modalOpen: null, // 'settings' | 'organize' | 'quicklook' | null
    organizeItems: [],
    organizeMode: 'auto',
    organizeTargetTagId: 'tag_red',
    dragCardRelPath: null,
    dragCardRelPaths: [],
    dragCardFullPaths: [],
    dragCardFromLinkId: null,
    dragTagId: null,
    selectedRelPath: null,
    hoveredRelPath: null,
    selectedRelPaths: new Set(),
    lastSelectedRelPath: null,
    visibleFiles: [],
    qlFiles: [],
    qlIndex: -1,
  };

  // Thumbnail & rich card preview in-memory caches
  // Bounded LRU caches to keep renderer & GPU texture RAM lean
  const thumbDataCache = new Map();
  const MAX_RENDERER_THUMB_CACHE = 80;
  const cardPreviewCache = new Map();
  const MAX_RENDERER_PREVIEW_CACHE = 60;
  function getLruCache(map, key) {
    if (!map.has(key)) return undefined;
    const val = map.get(key);
    map.delete(key);
    map.set(key, val);
    return val;
  }
  function setLruCache(map, key, val, max) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > max) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }
  function trimLruCache(map, keep) {
    while (map.size > keep) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }
  function trySidebarHover(actionFn, targetEl) {
    if (!state.open || state.modalOpen || state.dragTagId || state.inlineEditing) return;
    if (!state.hasPointerMovedSinceOpen) {
      state.pendingHoverAction = { fn: actionFn, el: targetEl || null };
      return;
    }
    actionFn();
  }
  let thumbQueueRunning = false;
  const thumbQueue = [];

  // Single active inline audio/video preview controller
  let activeInlineMedia = null; // { relPath, el, cardEl, kind }

  const PLAY_SVG = `<svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor"><path d="M5.2 3.3c0-.55.6-.9 1.08-.6l6.4 4.1c.43.28.43.92 0 1.2l-6.4 4.1c-.48.3-1.08-.05-1.08-.6V3.3Z"/></svg>`;
  const PAUSE_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><rect x="3.5" y="3" width="3.2" height="10" rx="1"/><rect x="9.3" y="3" width="3.2" height="10" rx="1"/></svg>`;

  // DOM refs
  const edgeDrawer = document.getElementById('edgeDrawer');
  const drawerBody = document.getElementById('drawerBody');
  const drawerSearch = document.getElementById('drawerSearch');
  const btnClearSearch = document.getElementById('btnClearSearch');
  const btnPinDrawer = document.getElementById('btnPinDrawer');
  const btnOpenSettings = document.getElementById('btnOpenSettings');
  const btnOpenVaultDir = document.getElementById('btnOpenVaultDir');
  const vaultDirLabel = document.getElementById('vaultDirLabel');
  const btnChangeVaultDir = document.getElementById('btnChangeVaultDir');
  const btnOrganizeDesktop = document.getElementById('btnOrganizeDesktop');
  const btnQuickImport = document.getElementById('btnQuickImport');

  const settingsModal = document.getElementById('settingsModal');
  const organizeModal = document.getElementById('organizeModal');
  const quickLookModal = document.getElementById('quickLookModal');
  const toastHost = document.getElementById('toastHost');

  // ============================================================================
  // Helpers
  // ============================================================================
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    const val = n / Math.pow(1024, i);
    return `${val >= 100 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
  }

  function formatDateShort(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const now = new Date();
    const pad = v => String(v).padStart(2, '0');
    if (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    ) {
      return `今天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    if (d.getFullYear() === now.getFullYear()) {
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function baseNameOfPath(p) {
    const clean = String(p || '').replace(/[\\/]+$/, '');
    const parts = clean.split(/[\\/]/);
    return parts[parts.length - 1] || clean || '收纳目录';
  }

  function showToast(msg) {
    const el = document.createElement('div');
    el.className = 'toast-item';
    el.textContent = msg;
    toastHost.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 240);
    }, 2200);
  }

  function getCategorySvg(category) {
    switch (category) {
      case 'app':
        return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/></svg>`;
      case 'folder':
        return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6.5A2.5 2.5 0 0 1 5.5 4h4l2 2.2h7A2.5 2.5 0 0 1 21 8.7v8.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11Z"/></svg>`;
      case 'image':
        return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 16-5-5-6 6-2.5-2.5L3 19"/></svg>`;
      case 'video':
        return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2.5"/><polygon points="10,9 16,12 10,15" fill="currentColor" stroke="none"/></svg>`;
      case 'audio':
        return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/></svg>`;
      case 'archive':
        return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2.2"/><line x1="12" y1="3" x2="12" y2="21"/><line x1="9.5" y1="7" x2="14.5" y2="7"/><line x1="9.5" y1="11" x2="14.5" y2="11"/><line x1="9.5" y1="15" x2="14.5" y2="15"/></svg>`;
      case 'code':
        return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="8 7 3 12 8 17"/><polyline points="16 7 21 12 16 17"/><line x1="14" y1="5" x2="10" y2="19"/></svg>`;
      case 'design':
        return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 3 21 8 12 13 3 8 12 3"/><polyline points="3 13 12 18 21 13"/><polyline points="3 17 12 22 21 17"/></svg>`;
      default:
        return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l5 5v12a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 20V4.5A1.5 1.5 0 0 1 6 3Z"/><polyline points="14 3 14 8 19 8"/><line x1="8.5" y1="13" x2="15.5" y2="13"/><line x1="8.5" y1="16.5" x2="13.5" y2="16.5"/></svg>`;
    }
  }

  // ============================================================================
  // Hit-Rect Synchronization with Electron Main Process (Click-Through Engine)
  // ============================================================================
  let hitRectRaf = 0;
  function scheduleSyncHitRects() {
    if (hitRectRaf) return;
    hitRectRaf = requestAnimationFrame(() => {
      hitRectRaf = 0;
      syncHitRectsNow();
    });
  }

  function syncHitRectsNow() {
    const rects = [];
    const hasModal = !!state.modalOpen;
    const activePop = document.getElementById('nodeTagPickerPop') || document.getElementById('ctxMenu');
    const webSearchInput = document.getElementById('webSearchInput');
    const searchFocused = document.activeElement === drawerSearch || (webSearchInput && document.activeElement === webSearchInput);
    const lockOpen = !!(hasModal || state.inlineEditing || activePop || searchFocused);

    if (state.open && edgeDrawer) {
      const edge = state.settings?.dockEdge || 'left';
      const drawerW = edgeDrawer.offsetWidth || 274;
      const drawerH = edgeDrawer.offsetHeight || 112;
      // Use tight target drawer bounds so leaving the panel triggers collapse promptly
      const dr = edge === 'right'
        ? { left: window.innerWidth - drawerW - 10, top: 10, right: window.innerWidth, bottom: window.innerHeight - 10 }
        : edge === 'top'
          ? { left: 14, top: 0, right: window.innerWidth - 14, bottom: drawerH + 12 }
          : { left: 0, top: 10, right: drawerW + 12, bottom: window.innerHeight - 10 };
      rects.push(dr);
      const bubble = document.getElementById('tagArchiveBrowser');
      if (bubble) {
        const br = bubble.getBoundingClientRect();
        if (br.width > 10 && br.height > 10) {
          if (edge === 'right') {
            rects.push({
              left: br.left,
              top: Math.min(dr.top, br.top),
              right: Math.max(dr.left + 4, br.right + 24),
              bottom: Math.max(dr.bottom, br.bottom),
            });
          } else if (edge === 'top') {
            rects.push({
              left: br.left,
              top: Math.min(dr.bottom - 4, br.top - 24),
              right: br.right,
              bottom: br.bottom,
            });
          } else {
            rects.push({
              left: Math.min(dr.right - 4, br.left - 24),
              top: Math.min(dr.top, br.top),
              right: br.right,
              bottom: Math.max(dr.bottom, br.bottom),
            });
          }
        }
      }
    }

    for (const id of ['nodeTagPickerPop', 'ctxMenu']) {
      const el = document.getElementById(id);
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
        }
      }
    }

    api.setHitRects(rects, lockOpen, hasModal);
  }

  // ============================================================================
  // Data Helpers
  // ============================================================================
  function getTagById(tagId) {
    return state.tags.find(t => t.id === tagId) || null;
  }

  function getLinkedFolderById(linkId) {
    return (state.linkedFolders || []).find(f => f.id === linkId) || null;
  }

  function isLinkedViewId(viewId) {
    return typeof viewId === 'string' && viewId.startsWith('__link__:');
  }

  function getLinkIdFromView(viewId) {
    return isLinkedViewId(viewId) ? viewId.slice('__link__:'.length) : null;
  }

  function getFilesForView(viewId) {
    let list;
    if (isLinkedViewId(viewId)) {
      const linkId = getLinkIdFromView(viewId);
      const cached = state.linkedFilesCache.get(linkId);
      list = Array.isArray(cached?.files) ? cached.files.slice() : [];
    } else if (viewId === '__all__') {
      list = state.files.slice();
    } else if (viewId === '__untagged__') {
      list = state.files.filter(f => !f.tagId);
    } else {
      list = state.files.filter(f => f.tagId === viewId);
    }
    return list;
  }

  function resolveSafeDropEffect(dt, preferred = 'move') {
    const allowed = String(dt?.effectAllowed || 'all').toLowerCase();
    if (allowed === 'all' || allowed === 'uninitialized') return preferred;
    if (preferred === 'move' && allowed.includes('move')) return 'move';
    if (preferred === 'copy' && allowed.includes('copy')) return 'copy';
    if (allowed.includes('copy')) return 'copy';
    if (allowed.includes('move')) return 'move';
    if (allowed.includes('link')) return 'link';
    return 'copy';
  }

  function isCopyOnlyDragSource(dt) {
    const allowed = String(dt?.effectAllowed || '').toLowerCase();
    return Boolean(allowed && allowed !== 'all' && allowed !== 'uninitialized' && !allowed.includes('move'));
  }

  function extractDroppedFilePaths(dataTransfer) {
    if (!dataTransfer) return [];
    const files = Array.from(dataTransfer.files || []);
    const paths = [];
    const seen = new Set();
    for (const f of files) {
      const p = api.getPathForFile(f);
      if (p && !seen.has(p)) {
        seen.add(p);
        paths.push(p);
      }
    }
    if (!paths.length && typeof dataTransfer.getData === 'function') {
      try {
        const uriList = dataTransfer.getData('text/uri-list') || '';
        for (const rawLine of uriList.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#') || !/^file:\/\//i.test(line)) continue;
          let decoded = decodeURIComponent(line.replace(/^file:\/\//i, ''));
          if (/^\/[a-zA-Z]:\//.test(decoded)) decoded = decoded.slice(1);
          decoded = decoded.replace(/\//g, '\\');
          if (decoded && !seen.has(decoded)) {
            seen.add(decoded);
            paths.push(decoded);
          }
        }
      } catch {}
    }
    return paths;
  }

  // ============================================================================
  // Inline Audio / Video Preview & Rich Card Covers
  // ============================================================================
  function formatDuration(sec) {
    const s = Number(sec);
    if (!Number.isFinite(s) || s < 0) return '0:00';
    const total = Math.floor(s);
    const m = Math.floor(total / 60);
    const r = total % 60;
    return `${m}:${String(r).padStart(2, '0')}`;
  }

  function stopInlineMedia() {
    if (!activeInlineMedia) return;
    const { el, cardEl, kind } = activeInlineMedia;
    activeInlineMedia = null;
    try {
      el.pause();
      el.removeAttribute('src');
      el.load();
      if (kind === 'video' && el.isConnected) el.remove();
    } catch {}
    if (cardEl && cardEl.isConnected) {
      cardEl.classList.remove('is-playing', 'has-active-media');
      const btn = cardEl.querySelector('.card-media-play-btn');
      if (btn) btn.innerHTML = PLAY_SVG;
    }
  }

  function toggleCardMediaPlayback(file, cardEl) {
    const isSame = activeInlineMedia && activeInlineMedia.relPath === file.relPath && activeInlineMedia.cardEl === cardEl;
    if (isSame) {
      const { el } = activeInlineMedia;
      const btn = cardEl.querySelector('.card-media-play-btn');
      if (el.paused) {
        el.play().catch(() => {});
        cardEl.classList.add('is-playing');
        if (btn) btn.innerHTML = PAUSE_SVG;
      } else {
        el.pause();
        cardEl.classList.remove('is-playing');
        if (btn) btn.innerHTML = PLAY_SVG;
      }
      return;
    }

    stopInlineMedia();
    const mediaUrl = file.relPath
      ? api.getMediaUrl(file.relPath, file.mtimeMs, file.linkId)
      : api.getAbsMediaUrl(file.fullPath, file.mtimeMs);
    const kind = file.category === 'video' ? 'video' : 'audio';
    const thumbEl = cardEl.querySelector('.tag-node-thumb');
    const playBtn = cardEl.querySelector('.card-media-play-btn');
    const fillEl = cardEl.querySelector('.card-media-fill');
    const timeEl = cardEl.querySelector('.card-media-time');
    const trackEl = cardEl.querySelector('.card-media-track');

    let mediaEl;
    if (kind === 'video') {
      mediaEl = document.createElement('video');
      mediaEl.className = 'card-inline-video';
      mediaEl.playsInline = true;
      mediaEl.preload = 'auto';
      mediaEl.src = mediaUrl;
      thumbEl.appendChild(mediaEl);
    } else {
      mediaEl = new Audio(mediaUrl);
      mediaEl.preload = 'auto';
    }

    activeInlineMedia = { relPath: file.relPath, el: mediaEl, cardEl, kind };
    cardEl.classList.add('has-active-media', 'is-playing');
    if (playBtn) playBtn.innerHTML = PAUSE_SVG;
    if (timeEl) timeEl.textContent = '0:00';
    if (fillEl) fillEl.style.width = '0%';

    const syncBar = () => {
      if (!activeInlineMedia || activeInlineMedia.el !== mediaEl) return;
      const dur = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : 0;
      const cur = mediaEl.currentTime || 0;
      if (fillEl) fillEl.style.width = dur > 0 ? `${Math.min(100, (cur / dur) * 100)}%` : '0%';
      if (timeEl) timeEl.textContent = dur > 0 ? `${formatDuration(cur)} / ${formatDuration(dur)}` : formatDuration(cur);
    };

    mediaEl.addEventListener('loadedmetadata', syncBar);
    mediaEl.addEventListener('timeupdate', syncBar);
    mediaEl.addEventListener('ended', () => {
      if (!activeInlineMedia || activeInlineMedia.el !== mediaEl) return;
      cardEl.classList.remove('is-playing');
      if (playBtn) playBtn.innerHTML = PLAY_SVG;
      if (fillEl) fillEl.style.width = '100%';
    });
    mediaEl.addEventListener('error', () => {
      if (!activeInlineMedia || activeInlineMedia.el !== mediaEl) return;
      stopInlineMedia();
      showToast('该媒体格式暂不支持内嵌播放，可双击用系统播放器打开');
    });

    if (trackEl) {
      trackEl.onclick = ev => {
        ev.stopPropagation();
        const r = trackEl.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
        if (Number.isFinite(mediaEl.duration) && mediaEl.duration > 0) {
          mediaEl.currentTime = ratio * mediaEl.duration;
          syncBar();
        }
      };
    }

    mediaEl.play().catch(() => {
      cardEl.classList.remove('is-playing');
      if (playBtn) playBtn.innerHTML = PLAY_SVG;
    });
  }

  // ============================================================================
  // Bundled Mozilla PDF.js Loader (Offline CJK PDF Covers & Multi-Page Quick Look)
  // ============================================================================
  const PDFJS_BASE_URL = new URL('./vendor/pdfjs/', location.href).href;
  let pdfJsPromise = null;
  function loadPdfJs() {
    if (!pdfJsPromise) {
      pdfJsPromise = import('./vendor/pdfjs/pdf.min.mjs').then(lib => {
        lib.GlobalWorkerOptions.workerSrc = PDFJS_BASE_URL + 'pdf.worker.min.mjs';
        return lib;
      }).catch(err => {
        pdfJsPromise = null;
        throw err;
      });
    }
    return pdfJsPromise;
  }

  function drawCheckerboard(ctx, w, h, cell = 12) {
    ctx.fillStyle = '#e5e7eb';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#d4d8e0';
    for (let y = 0; y < h; y += cell) {
      const rowOdd = Math.floor(y / cell) % 2;
      for (let x = rowOdd ? cell : 0; x < w; x += cell * 2) {
        ctx.fillRect(x, y, cell, cell);
      }
    }
  }

  async function renderPdfFirstPageThumb(mediaUrl, isAi = false) {
    try {
      const pdfjs = await loadPdfJs();
      const resp = await fetch(mediaUrl);
      if (!resp.ok) return null;
      const ab = await resp.arrayBuffer();
      const task = pdfjs.getDocument({
        data: new Uint8Array(ab),
        cMapUrl: PDFJS_BASE_URL + 'cmaps/',
        cMapPacked: true,
        standardFontDataUrl: PDFJS_BASE_URL + 'standard_fonts/',
      });
      const pdf = await task.promise;
      try {
        const page = await pdf.getPage(1);
        const vp0 = page.getViewport({ scale: 1 });
        const scale = Math.min(1.6, Math.max(0.2, 320 / Math.max(1, vp0.width)));
        const vp = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(vp.width));
        canvas.height = Math.max(1, Math.round(vp.height));
        const ctx = canvas.getContext('2d', { alpha: false });
        if (isAi) {
          drawCheckerboard(ctx, canvas.width, canvas.height, 10);
        } else {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        await page.render({ canvasContext: ctx, viewport: vp, background: isAi ? 'rgba(0,0,0,0)' : '#ffffff' }).promise;
        const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
        page.cleanup();
        return dataUrl;
      } finally {
        try { await pdf.destroy(); } catch {}
      }
    } catch {
      return null;
    }
  }

  function applyCardPreviewFallback(file, cardEl, info) {
    const fb = cardEl.querySelector('.file-fallback-icon');
    const imgEl = cardEl.querySelector('.card-thumb-img');
    if (!fb || !cardEl.isConnected) return;

    if (info?.coverDataUrl && imgEl && !imgEl.classList.contains('loaded')) {
      imgEl.src = info.coverDataUrl;
      imgEl.onload = () => {
        imgEl.classList.add('loaded');
        fb.style.display = 'none';
      };
      return;
    }

    if (info?.kind === 'sheet-cover' && Array.isArray(info.rows) && info.rows.length) {
      const rowsHtml = info.rows.slice(0, 7).map(r =>
        `<tr>${r.slice(0, 5).map(c => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`
      ).join('');
      const metaLabel = info.sheetCount > 1 ? `${info.sheetCount} 表` : escapeHtml(info.ext || 'XLSX');
      fb.innerHTML = `
        <div class="sheet-mini-cover">
          <div class="sheet-mini-head">
            <span class="sheet-mini-head-name">${escapeHtml(info.sheetName || 'Sheet1')}</span>
            <span>${metaLabel}</span>
          </div>
          <table class="sheet-mini-table"><tbody>${rowsHtml}</tbody></table>
        </div>
      `;
      return;
    }

    if (info?.kind === 'slide-cover' && (info.title || info.snippet)) {
      fb.innerHTML = `
        <div class="slide-mini-cover">
          <div class="slide-mini-top">
            <span>PPTX</span>
            <span>${info.slideCount ? `${info.slideCount} 页` : ''}</span>
          </div>
          <div class="slide-mini-title">${escapeHtml(info.title || file.name)}</div>
          <div class="slide-mini-body">${escapeHtml((info.snippet || '').slice(0, 220))}</div>
        </div>
      `;
      return;
    }

    if (info?.kind === 'doc-cover' && info.snippet) {
      const isCode = file.category === 'code';
      fb.innerHTML = `
        <div class="doc-mini-page ${isCode ? 'is-code' : ''}">
          <div class="doc-mini-badge">${escapeHtml(info.ext || file.ext)}</div>
          <div class="doc-mini-lines">${escapeHtml(info.snippet.slice(0, 320))}</div>
        </div>
      `;
      return;
    }

    if (info?.kind === 'folder') {
      const names = (info.items || []).slice(0, 3).map(it => `<div class="folder-mini-item">${escapeHtml(it.name)}</div>`).join('');
      fb.innerHTML = `
        <div class="folder-mini-cover">
          <div class="folder-mini-top">
            ${getCategorySvg('folder')}
            <span>${info.total || 0} 项</span>
          </div>
          <div class="folder-mini-items">${names || '<div class="folder-mini-item">空文件夹</div>'}</div>
        </div>
      `;
    }
  }

  // ============================================================================
  // Async Thumbnail & Cover Loader (OS Thumb + Video First Frame + Doc/MP3 Cover)
  // ============================================================================
  function enqueueThumb(file, cardEl) {
    const imgEl = cardEl.querySelector('.card-thumb-img');
    const fb = cardEl.querySelector('.file-fallback-icon');
    const key = `${file.fullPath}|${file.mtimeMs}`;

    if (thumbDataCache.has(key)) {
      const cached = getLruCache(thumbDataCache, key);
      if (cached && imgEl && imgEl.isConnected) {
        imgEl.src = cached;
        imgEl.classList.add('loaded');
        if (fb) fb.style.display = 'none';
        return;
      }
      if (cardPreviewCache.has(key)) {
        applyCardPreviewFallback(file, cardEl, getLruCache(cardPreviewCache, key));
        return;
      }
    }

    thumbQueue.push({ file, cardEl, imgEl, fb, key });
    if (!thumbQueueRunning) processThumbQueue();
  }

  async function processThumbQueue() {
    thumbQueueRunning = true;
    while (thumbQueue.length) {
      const batch = thumbQueue.splice(0, 4);
      await Promise.all(
        batch.map(async ({ file, cardEl, imgEl, fb, key }) => {
          if (!cardEl.isConnected) return;
          try {
            let thumbUrl = null;
            if (!file.isDirectory) {
              thumbUrl = await api.getThumbnail(file.fullPath, file.mtimeMs, file.category);
            }
            setLruCache(thumbDataCache, key, thumbUrl || null, MAX_RENDERER_THUMB_CACHE);
            if (thumbUrl && imgEl && imgEl.isConnected) {
              imgEl.src = thumbUrl;
              imgEl.onload = () => {
                imgEl.classList.add('loaded');
                if (fb) fb.style.display = 'none';
              };
              return;
            }

            // PDF & Illustrator (.ai PDF-compatible) real page-1 cover via bundled Mozilla PDF.js!
            const extUp = String(file.ext || '').toUpperCase();
            if (!file.isDirectory && (extUp === 'PDF' || extUp === 'AI')) {
              const pdfThumb = await renderPdfFirstPageThumb(
                api.getMediaUrl(file.relPath, file.mtimeMs, file.linkId),
                extUp === 'AI'
              );
              if (pdfThumb) {
                setLruCache(thumbDataCache, key, pdfThumb, MAX_RENDERER_THUMB_CACHE);
                if (imgEl && imgEl.isConnected) {
                  imgEl.src = pdfThumb;
                  imgEl.onload = () => {
                    imgEl.classList.add('loaded');
                    if (fb) fb.style.display = 'none';
                  };
                }
                return;
              }
            }

            // Fallback cover: Office (.docx/.pptx/.xlsx/.xls/.doc) / Text / Code / MP3 album art / Folder contents
            const needRichCover = file.isDirectory || file.category === 'document' || file.category === 'code' || file.category === 'audio';
            if (needRichCover) {
              let info = getLruCache(cardPreviewCache, key);
              if (info === undefined) {
                info = await api.getCardPreview(file.fullPath, file.isDirectory);
                setLruCache(cardPreviewCache, key, info || null, MAX_RENDERER_PREVIEW_CACHE);
              }
              if (info && cardEl.isConnected) {
                applyCardPreviewFallback(file, cardEl, info);
              }
            } else if (file.category === 'video' && cardEl.isConnected) {
              // Lightweight first-frame video poster fallback if OS didn't return a thumbnail
              const thumbEl = cardEl.querySelector('.tag-node-thumb');
              if (thumbEl && !thumbEl.querySelector('.card-poster-video')) {
                const pv = document.createElement('video');
                pv.className = 'card-inline-video card-poster-video';
                pv.muted = true;
                pv.preload = 'metadata';
                pv.style.pointerEvents = 'none';
                pv.src = api.getMediaUrl(file.relPath, file.mtimeMs, file.linkId) + '#t=0.2';
                pv.addEventListener('loadeddata', () => {
                  if (fb) fb.style.display = 'none';
                }, { once: true });
                pv.addEventListener('error', () => pv.remove(), { once: true });
                thumbEl.appendChild(pv);
              }
            }
          } catch {}
        })
      );
    }
    thumbQueueRunning = false;
  }

  // ============================================================================
  // Single-Path Unified Charcoal SVG Bubble Geometry (Left / Right / Top Beak)
  // ============================================================================
  function buildUnifiedTagBubblePath(w, h, beakPos, beakW = 18, edge = 'left') {
    const r = 16;
    const halfSpan = 42;
    const c1 = halfSpan * 0.54;
    const c2 = halfSpan * 0.34;

    if (edge === 'right') {
      // Right-docked drawer -> bubble sits on the left, beak points RIGHT
      const x0 = 0.5;
      const x1 = w - 0.5;
      const y0 = 0.5;
      const y1 = h - 0.5;
      const cy = Math.max(r + halfSpan + 6, Math.min(h - r - halfSpan - 6, beakPos));
      const tipX = w + beakW - 2.5;
      return [
        `M ${x0 + r} ${y0}`,
        `L ${x1 - r} ${y0}`,
        `A ${r} ${r} 0 0 1 ${x1} ${y0 + r}`,
        `L ${x1} ${cy - halfSpan}`,
        `C ${x1} ${cy - c1}, ${tipX} ${cy - c2}, ${tipX} ${cy}`,
        `C ${tipX} ${cy + c2}, ${x1} ${cy + c1}, ${x1} ${cy + halfSpan}`,
        `L ${x1} ${y1 - r}`,
        `A ${r} ${r} 0 0 1 ${x1 - r} ${y1}`,
        `L ${x0 + r} ${y1}`,
        `A ${r} ${r} 0 0 1 ${x0} ${y1 - r}`,
        `L ${x0} ${y0 + r}`,
        `A ${r} ${r} 0 0 1 ${x0 + r} ${y0}`,
        'Z',
      ].join(' ');
    }

    if (edge === 'top') {
      // Top-docked bar -> bubble sits BELOW, beak points UP
      const x0 = 0.5;
      const x1 = w - 0.5;
      const y0 = beakW + 0.5;
      const y1 = h + beakW - 0.5;
      const cx = Math.max(r + halfSpan + 6, Math.min(w - r - halfSpan - 6, beakPos));
      const tipY = 2.5;
      return [
        `M ${x0 + r} ${y0}`,
        `L ${cx - halfSpan} ${y0}`,
        `C ${cx - c1} ${y0}, ${cx - c2} ${tipY}, ${cx} ${tipY}`,
        `C ${cx + c2} ${tipY}, ${cx + c1} ${y0}, ${cx + halfSpan} ${y0}`,
        `L ${x1 - r} ${y0}`,
        `A ${r} ${r} 0 0 1 ${x1} ${y0 + r}`,
        `L ${x1} ${y1 - r}`,
        `A ${r} ${r} 0 0 1 ${x1 - r} ${y1}`,
        `L ${x0 + r} ${y1}`,
        `A ${r} ${r} 0 0 1 ${x0} ${y1 - r}`,
        `L ${x0} ${y0 + r}`,
        `A ${r} ${r} 0 0 1 ${x0 + r} ${y0}`,
        'Z',
      ].join(' ');
    }

    // Default: left-docked drawer -> bubble sits on the right, beak points LEFT
    const x0 = beakW + 0.5;
    const x1 = w + beakW - 0.5;
    const y0 = 0.5;
    const y1 = h - 0.5;
    const cy = Math.max(r + halfSpan + 6, Math.min(h - r - halfSpan - 6, beakPos));
    const tipX = 2.5;
    return [
      `M ${x0 + r} ${y0}`,
      `L ${x1 - r} ${y0}`,
      `A ${r} ${r} 0 0 1 ${x1} ${y0 + r}`,
      `L ${x1} ${y1 - r}`,
      `A ${r} ${r} 0 0 1 ${x1 - r} ${y1}`,
      `L ${x0 + r} ${y1}`,
      `A ${r} ${r} 0 0 1 ${x0} ${y1 - r}`,
      `L ${x0} ${cy + halfSpan}`,
      `C ${x0} ${cy + c1}, ${tipX} ${cy + c2}, ${tipX} ${cy}`,
      `C ${tipX} ${cy - c2}, ${x0} ${cy - c1}, ${x0} ${cy - halfSpan}`,
      `L ${x0} ${y0 + r}`,
      `A ${r} ${r} 0 0 1 ${x0 + r} ${y0}`,
      'Z',
    ].join(' ');
  }

  function closeTagArchiveBrowser() {
    stopInlineMedia();
    state.activeTagId = null;
    state.selectedRelPath = null;
    state.visibleFiles = [];
    document.querySelectorAll('.tag-archive-row').forEach(el => el.classList.remove('active-tag'));
    document.getElementById('tagArchiveBrowser')?.remove();
    scheduleSyncHitRects();
  }

  // ============================================================================
  // Sidebar Tag List Rendering
  // ============================================================================
  function renderDrawer() {
    if (!state.settings) return;

    // Sync pin button, edge dock orientation & edge hint class
    const dockEdge = state.settings.dockEdge || 'left';
    document.body.classList.toggle('dock-left', dockEdge === 'left');
    document.body.classList.toggle('dock-right', dockEdge === 'right');
    document.body.classList.toggle('dock-top', dockEdge === 'top');
    btnPinDrawer.classList.toggle('active', !!state.settings.pinned);
    btnPinDrawer.setAttribute('aria-pressed', state.settings.pinned ? 'true' : 'false');
    document.body.classList.toggle('show-edge-hint', !!state.settings.showEdgeHint);
    applyEdgeHintCssPos(state.settings.dockEdge, state.settings.edgeHintOffsetRatio);

    // Sync vault path footer
    const isDeskVault = !!state.settings.isDesktopHiddenVault || baseNameOfPath(state.settings.storageDir) === '.TuckIn收纳箱';
    vaultDirLabel.textContent = isDeskVault ? '桌面 · 隐藏收纳箱' : baseNameOfPath(state.settings.storageDir);
    btnOpenVaultDir.title = isDeskVault
      ? `当前保存目录：${state.settings.storageDir}（已从桌面隐藏，收纳文件不会摆在桌面上）\n点击打开文件夹`
      : `当前保存目录：${state.settings.storageDir}\n点击打开文件夹`;

    const q = state.searchQuery.trim().toLowerCase();
    btnClearSearch.style.display = q ? 'inline-flex' : 'none';

    drawerBody.innerHTML = '';

    // 1. Quick Views: All Files + Untagged
    const quickList = document.createElement('div');
    quickList.className = 'tag-archive-list';

    const allRow = createQuickRow({
      id: '__all__',
      name: t('allFiles'),
      count: state.files.length,
      dotClass: 'is-all',
      dotHtml: `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2.2" y="2.2" width="4.6" height="4.6" rx="1"/><rect x="9.2" y="2.2" width="4.6" height="4.6" rx="1"/><rect x="2.2" y="9.2" width="4.6" height="4.6" rx="1"/><rect x="9.2" y="9.2" width="4.6" height="4.6" rx="1"/></svg>`,
      dropTagId: null,
    });
    const untaggedCount = state.files.filter(f => !f.tagId).length;
    const untaggedRow = createQuickRow({
      id: '__untagged__',
      name: t('untagged'),
      count: untaggedCount,
      dotClass: 'is-untagged',
      dotHtml: '',
      dropTagId: null,
    });
    quickList.appendChild(allRow);
    quickList.appendChild(untaggedRow);

    // Optional Perpetual Calendar & Daily Todo entry (toggleable in Settings)
    if (state.settings?.enableCalendar !== false) {
      const todayKey = formatDateKey(new Date());
      const todayTodos = Array.isArray(state.calendarTodos?.[todayKey]) ? state.calendarTodos[todayKey] : [];
      const pendingCount = todayTodos.filter(x => !x.done).length;
      const dayNum = new Date().getDate();
      const calRow = createQuickRow({
        id: '__calendar__',
        name: t('calTitle'),
        count: pendingCount > 0 ? pendingCount : `${new Date().getMonth() + 1}/${dayNum}`,
        dotClass: 'is-calendar',
        dotHtml: String(dayNum),
        dropTagId: null,
      });
      quickList.appendChild(calRow);
    }

    drawerBody.appendChild(quickList);

    const sep = document.createElement('div');
    sep.className = 'drawer-sep';
    drawerBody.appendChild(sep);

    // 2. Section Header + Add/Manage Custom Color Tags
    const secHead = document.createElement('div');
    secHead.className = 'sb-section-head';
    secHead.innerHTML = `
      <span class="sb-section-title">${escapeHtml(t('secTags'))}</span>
      <div class="sb-section-actions">
        <button type="button" id="btnManageTagsSwatch" class="sb-mini-icon-btn" title="新增或管理颜色标签">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2.2" y="2.6" width="5" height="10.8" rx="1.2"/>
            <path d="M7.2 4.3 10.3 3.4a1.05 1.05 0 0 1 1.3.72l2 7.3a1.05 1.05 0 0 1-.72 1.3l-2.7.75"/>
            <path d="M7.2 13.4h5.1a1.05 1.05 0 0 0 1.05-1.05v-.85"/>
            <circle cx="4.7" cy="11.1" r="0.65" fill="currentColor" stroke="none"/>
          </svg>
        </button>
      </div>
    `;
    secHead.querySelector('#btnManageTagsSwatch')?.addEventListener('click', ev => {
      ev.stopPropagation();
      openTagColorPicker(null, ev.currentTarget);
    });
    drawerBody.appendChild(secHead);

    // 3. Color Tag Rows
    const listEl = document.createElement('div');
    listEl.className = 'tag-archive-list';

    const visibleTags = state.tags;

    for (const tag of visibleTags) {
      const count = getFilesForView(tag.id).length;
      const row = document.createElement('div');
      row.className = 'tag-archive-row' + (state.activeTagId === tag.id ? ' active-tag' : '');
      row.dataset.tid = tag.id;
      row.draggable = true;
      row.innerHTML = `
        <span class="tag-archive-dot" style="background:${escapeHtml(tag.color)};"></span>
        <span class="tag-archive-name" title="双击重命名 · 按住上下拖动排序 · 拖入文件归类">${escapeHtml(tagLabel(tag))}</span>
        <span class="tag-archive-count">${count}</span>
      `;

      const nameEl = row.querySelector('.tag-archive-name');
      let editingName = false;

      const startInlineRename = ev => {
        ev.stopPropagation();
        ev.preventDefault();
        if (editingName) return;
        editingName = true;
        state.inlineEditing = true;
        api.focusOverlay();
        scheduleSyncHitRects();

        const inp = document.createElement('input');
        inp.type = 'text';
        inp.value = tag.name;
        inp.className = 'tag-inline-input';
        nameEl.replaceWith(inp);
        inp.focus({ preventScroll: true });
        inp.select();

        const onOutsideDown = oe => {
          if (!editingName) {
            document.removeEventListener('pointerdown', onOutsideDown, true);
            return;
          }
          if (oe.target === inp) return;
          finish(false);
        };

        const finish = async cancel => {
          if (!editingName) return;
          editingName = false;
          state.inlineEditing = false;
          document.removeEventListener('pointerdown', onOutsideDown, true);
          const next = cancel ? tag.name : (inp.value.trim() || tag.name);
          if (inp.isConnected) {
            nameEl.textContent = next;
            inp.replaceWith(nameEl);
          }
          if (next !== tag.name) {
            const res = await api.renameTag(tag.id, next);
            if (res?.ok) {
              state.tags = res.tags;
              state.files = res.files;
              showToast(`标签已重命名为「${next}」`);
            }
          }
          renderDrawer();
          if (state.activeTagId === tag.id) openTagArchiveBrowser(tag.id, true);
          scheduleSyncHitRects();
        };

        inp.addEventListener('mousedown', e => e.stopPropagation());
        inp.addEventListener('pointerdown', e => e.stopPropagation());
        inp.addEventListener('click', e => e.stopPropagation());
        inp.addEventListener('blur', () => finish(false));
        inp.addEventListener('keydown', ke => {
          if (ke.key === 'Enter') { ke.preventDefault(); finish(false); }
          if (ke.key === 'Escape') { ke.preventDefault(); finish(true); }
        });
        setTimeout(() => document.addEventListener('pointerdown', onOutsideDown, true), 0);
      };

      row.addEventListener('dblclick', startInlineRename);
      row.addEventListener('mouseenter', () => {
        if (editingName) return;
        if (state.activeTagId === '__search__' && state.searchQuery.trim() && document.activeElement === drawerSearch) return;
        trySidebarHover(() => openTagArchiveBrowser(tag.id, true, row), row);
      });
      row.addEventListener('click', ev => {
        if (editingName || ev.target.tagName === 'INPUT') return;
        state.hasPointerMovedSinceOpen = true;
        state.pendingHoverAction = null;
        if (document.activeElement === drawerSearch) drawerSearch.blur();
        openTagArchiveBrowser(tag.id, false, row);
      });

      // Tag row drag-to-reorder (up/down in left/right dock, left/right in top dock)
      row.addEventListener('dragstart', ev => {
        if (editingName) { ev.preventDefault(); return; }
        state.dragTagId = tag.id;
        row.classList.add('tag-dragging');
        ev.dataTransfer.effectAllowed = 'move';
        try { ev.dataTransfer.setData('application/x-desktag-tag', tag.id); } catch {}
      });
      row.addEventListener('dragend', () => {
        state.dragTagId = null;
        row.classList.remove('tag-dragging');
        document.querySelectorAll('.tag-archive-row').forEach(r => r.classList.remove('tag-drop-before', 'tag-drop-after', 'drop-target'));
      });

      bindRowDropTarget(row, tag.id, tag.name);
      listEl.appendChild(row);
    }

    // Always place the single "Websites" entry at the end of the tag group, right above the Mapped Folders divider
    if (webUI) {
      listEl.appendChild(webUI.createSidebarRow());
    }

    drawerBody.appendChild(listEl);

    // 4. Custom Mapped Local Folders (Zero-Copy Live Mirror of Local OS Folders)
    const linkSep = document.createElement('div');
    linkSep.className = 'drawer-sep';
    drawerBody.appendChild(linkSep);

    const linkHead = document.createElement('div');
    linkHead.className = 'sb-section-head';
    linkHead.innerHTML = `
      <span class="sb-section-title">${escapeHtml(t('secLinked'))}</span>
      <div class="sb-section-actions">
        <button type="button" id="btnAddLinkedFolder" class="sb-mini-icon-btn" title="映射电脑本地文件夹到 Tuck In（不移动原文件）">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <line x1="8" y1="3" x2="8" y2="13"/>
            <line x1="3" y1="8" x2="13" y2="8"/>
          </svg>
        </button>
      </div>
    `;
    const handleAddLinkedFolder = async () => {
      const res = await api.pickAndAddLinkedFolder();
      if (res && !res.canceled && res.ok) {
        state.linkedFolders = res.linkedFolders || state.linkedFolders;
        renderDrawer();
        if (res.folder?.id) {
          openTagArchiveBrowser(`__link__:${res.folder.id}`, false);
          showToast(res.existed ? `「${res.folder.name}」已在映射列表中` : `已映射本地文件夹「${res.folder.name}」`);
        }
      } else if (res && !res.canceled && res.error) {
        showToast(res.error);
      }
    };
    linkHead.querySelector('#btnAddLinkedFolder')?.addEventListener('click', ev => {
      ev.stopPropagation();
      handleAddLinkedFolder();
    });
    drawerBody.appendChild(linkHead);

    const visibleLinks = state.linkedFolders || [];

    if (visibleLinks.length) {
      const linkListEl = document.createElement('div');
      linkListEl.className = 'tag-archive-list';
      for (const lf of visibleLinks) {
        const linkViewId = `__link__:${lf.id}`;
        const row = document.createElement('div');
        row.className = 'tag-archive-row' + (state.activeTagId === linkViewId ? ' active-tag' : '') + (lf.exists ? '' : ' is-missing');
        row.dataset.tid = linkViewId;
        row.title = `${lf.dirPath}\n双击重命名显示别名 · 右键打开目录或取消映射`;
        row.innerHTML = `
          <span class="tag-archive-dot is-linked">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M1.8 4.2a1.2 1.2 0 0 1 1.2-1.2h3.2l1.4 1.5h5.4a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3a1.2 1.2 0 0 1-1.2-1.2V4.2Z"/>
            </svg>
          </span>
          <span class="tag-archive-name">${escapeHtml(lf.name)}</span>
          <span class="tag-archive-count">${lf.exists ? lf.itemCount : escapeHtml(t('offline'))}</span>
        `;

        const nameEl = row.querySelector('.tag-archive-name');
        let editingAlias = false;
        const startAliasRename = ev => {
          if (ev) { ev.stopPropagation(); ev.preventDefault(); }
          if (editingAlias) return;
          editingAlias = true;
          state.inlineEditing = true;
          api.focusOverlay();
          scheduleSyncHitRects();

          const inp = document.createElement('input');
          inp.type = 'text';
          inp.value = lf.name;
          inp.className = 'tag-inline-input';
          nameEl.replaceWith(inp);
          inp.focus({ preventScroll: true });
          inp.select();

          const finish = async cancel => {
            if (!editingAlias) return;
            editingAlias = false;
            state.inlineEditing = false;
            const next = cancel ? lf.name : (inp.value.trim() || lf.name);
            if (inp.isConnected) {
              nameEl.textContent = next;
              inp.replaceWith(nameEl);
            }
            if (next !== lf.name) {
              const res = await api.renameLinkedFolder(lf.id, next);
              if (res?.ok) {
                state.linkedFolders = res.linkedFolders || state.linkedFolders;
                showToast(`映射名称已改为「${next}」（原文件夹名不变）`);
              }
            }
            renderDrawer();
            if (state.activeTagId === linkViewId) openTagArchiveBrowser(linkViewId, true);
            scheduleSyncHitRects();
          };
          inp.addEventListener('mousedown', e => e.stopPropagation());
          inp.addEventListener('click', e => e.stopPropagation());
          inp.addEventListener('blur', () => finish(false));
          inp.addEventListener('keydown', ke => {
            if (ke.key === 'Enter') { ke.preventDefault(); finish(false); }
            if (ke.key === 'Escape') { ke.preventDefault(); finish(true); }
          });
        };

        row.addEventListener('dblclick', startAliasRename);
        row.addEventListener('mouseenter', () => {
          if (editingAlias) return;
          if (state.activeTagId === '__search__' && state.searchQuery.trim() && document.activeElement === drawerSearch) return;
          trySidebarHover(() => openTagArchiveBrowser(linkViewId, true, row), row);
        });
        row.addEventListener('click', ev => {
          if (editingAlias || ev.target.tagName === 'INPUT') return;
          state.hasPointerMovedSinceOpen = true;
          state.pendingHoverAction = null;
          if (document.activeElement === drawerSearch) drawerSearch.blur();
          openTagArchiveBrowser(linkViewId, false, row);
        });
        row.addEventListener('contextmenu', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          openLinkedFolderContextMenu(lf, ev.clientX, ev.clientY, startAliasRename);
        });

        // Allow dropping files onto mapped folder row to move/copy right into that OS folder!
        row.addEventListener('dragover', ev => {
          if (state.dragTagId) return;
          ev.preventDefault();
          const isInternalDrag = !!(state.dragCardRelPath || state.dragCardRelPaths.length);
          const preferred = isInternalDrag ? 'move' : (state.settings?.dropAction === 'copy' ? 'copy' : 'move');
          ev.dataTransfer.dropEffect = resolveSafeDropEffect(ev.dataTransfer, preferred);
          row.classList.add('drop-target');
        });
        row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
        row.addEventListener('drop', async ev => {
          row.classList.remove('drop-target');
          if (state.dragTagId) return;
          ev.preventDefault();
          ev.stopPropagation();
          const isInternal = state.dragCardFullPaths.length > 0;
          const paths = isInternal
            ? state.dragCardFullPaths.slice()
            : extractDroppedFilePaths(ev.dataTransfer);
          const forcedMode = !isInternal && isCopyOnlyDragSource(ev.dataTransfer) ? 'copy' : undefined;
          state.dragCardRelPath = null;
          state.dragCardRelPaths = [];
          state.dragCardFullPaths = [];
          state.dragCardFromLinkId = null;
          if (!paths.length) return;
          const res = await api.ingestIntoLinkedFolder(lf.id, '', paths, forcedMode);
          if (res?.ok) {
            state.linkedFolders = res.linkedFolders || state.linkedFolders;
            state.linkedFilesCache.set(lf.id, { subRel: '', currentDir: res.currentDir, files: res.files || [] });
            await refreshFiles();
            if (res.added?.length) showToast(`已放入 ${res.added.length} 个文件到「${lf.name}」`);
          }
        });

        linkListEl.appendChild(row);
      }
      drawerBody.appendChild(linkListEl);
    } else if (!q) {
      const addEmptyBtn = document.createElement('button');
      addEmptyBtn.type = 'button';
      addEmptyBtn.className = 'linked-add-empty-btn';
      addEmptyBtn.innerHTML = `<span>${escapeHtml(t('addLinkedBtn'))}</span>`;
      addEmptyBtn.title = '选择电脑中任意文件夹映射到 Tuck In（如 下载 / 素材库，不移动原文件）';
      addEmptyBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        handleAddLinkedFolder();
      });
      drawerBody.appendChild(addEmptyBtn);
    }

    scheduleSyncHitRects();
  }

  function createQuickRow({ id, name, count, dotClass, dotHtml, dropTagId }) {
    const row = document.createElement('div');
    row.className = 'tag-archive-row' + (state.activeTagId === id ? ' active-tag' : '');
    row.dataset.tid = id;
    row.innerHTML = `
      <span class="tag-archive-dot ${dotClass}">${dotHtml}</span>
      <span class="tag-archive-name">${escapeHtml(name)}</span>
      <span class="tag-archive-count">${count}</span>
    `;
    row.addEventListener('mouseenter', () => {
      if (state.activeTagId === '__search__' && state.searchQuery.trim() && document.activeElement === drawerSearch) return;
      trySidebarHover(() => openTagArchiveBrowser(id, true, row), row);
    });
    row.addEventListener('click', () => {
      state.hasPointerMovedSinceOpen = true;
      state.pendingHoverAction = null;
      if (document.activeElement === drawerSearch) drawerSearch.blur();
      openTagArchiveBrowser(id, false, row);
    });
    bindRowDropTarget(row, dropTagId, name);
    return row;
  }

  function setSelection(relPaths, primaryRel = null) {
    const valid = new Set(state.visibleFiles.map(f => f.relPath));
    const next = new Set();
    for (const r of (relPaths || [])) {
      if (valid.has(r)) next.add(r);
    }
    state.selectedRelPaths = next;
    if (primaryRel && next.has(primaryRel)) {
      state.selectedRelPath = primaryRel;
      state.lastSelectedRelPath = primaryRel;
    } else if (next.size) {
      const last = [...next][next.size - 1];
      state.selectedRelPath = last;
      state.lastSelectedRelPath = last;
    } else {
      state.selectedRelPath = null;
      state.lastSelectedRelPath = null;
    }
  }

  function clearSelection() {
    state.selectedRelPaths.clear();
    state.selectedRelPath = null;
    state.lastSelectedRelPath = null;
  }

  function getSelectedFiles() {
    if (!state.selectedRelPaths.size) return [];
    return state.visibleFiles.filter(f => state.selectedRelPaths.has(f.relPath));
  }

  function syncCardSelectionUI(winEl) {
    if (!winEl || !winEl.isConnected) return;
    const grid = winEl.querySelector('#tagBrowserGrid');
    const count = state.selectedRelPaths.size;
    if (grid) {
      grid.classList.toggle('has-multi-select', count >= 2);
      grid.querySelectorAll('.tag-node-card').forEach(c => {
        c.classList.toggle('selected', state.selectedRelPaths.has(c.dataset.rel));
      });
    }
    const footLeft = winEl.querySelector('#tagBrowserFootLeft');
    if (footLeft) {
      if (count >= 2) {
        footLeft.innerHTML = `
          <div class="batch-sel-bar">
            <span class="batch-sel-pill">${escapeHtml(t('selectedCount', { n: count }))}</span>
            <button type="button" class="batch-sel-btn" id="btnBatchMoveTag">${escapeHtml(t('moveToTag'))}</button>
            <button type="button" class="batch-sel-btn subtle" id="btnBatchClearSel">${escapeHtml(t('clearSelection'))}</button>
            <span style="color:#858585;">${escapeHtml(t('batchDragHint'))}</span>
          </div>
        `;
        footLeft.querySelector('#btnBatchMoveTag')?.addEventListener('click', ev => {
          ev.stopPropagation();
          const chosen = getSelectedFiles();
          if (chosen.length) openTagColorPicker(chosen, ev.currentTarget);
        });
        footLeft.querySelector('#btnBatchClearSel')?.addEventListener('click', ev => {
          ev.stopPropagation();
          clearSelection();
          syncCardSelectionUI(winEl);
        });
      } else {
        footLeft.textContent = footLeft.dataset.defaultHint || '';
      }
    }
  }

  function bindRowDropTarget(row, targetTagId, label) {
    row.addEventListener('dragover', ev => {
      // Case 0: Reordering tag rows themselves
      if (state.dragTagId) {
        if (!targetTagId || state.dragTagId === targetTagId) return;
        ev.preventDefault();
        ev.dataTransfer.dropEffect = 'move';
        const r = row.getBoundingClientRect();
        const isTopBar = state.settings?.dockEdge === 'top';
        const before = isTopBar ? (ev.clientX < r.left + r.width / 2) : (ev.clientY < r.top + r.height / 2);
        row.classList.toggle('tag-drop-before', before);
        row.classList.toggle('tag-drop-after', !before);
        return;
      }
      ev.preventDefault();
      const isInternalDrag = !!(state.dragCardRelPath || state.dragCardRelPaths.length);
      const preferred = isInternalDrag ? 'move' : (state.settings?.dropAction === 'copy' ? 'copy' : 'move');
      ev.dataTransfer.dropEffect = resolveSafeDropEffect(ev.dataTransfer, preferred);
      row.classList.add('drop-target');
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('drop-target', 'tag-drop-before', 'tag-drop-after');
    });
    row.addEventListener('drop', async ev => {
      const wasBefore = row.classList.contains('tag-drop-before');
      row.classList.remove('drop-target', 'tag-drop-before', 'tag-drop-after');

      // Case 0: Commit tag row reorder
      if (state.dragTagId) {
        const srcTagId = state.dragTagId;
        state.dragTagId = null;
        if (!targetTagId || srcTagId === targetTagId) return;
        ev.preventDefault();
        ev.stopPropagation();
        const ids = state.tags.map(t => t.id);
        const fromIdx = ids.indexOf(srcTagId);
        if (fromIdx < 0) return;
        ids.splice(fromIdx, 1);
        let toIdx = ids.indexOf(targetTagId);
        if (toIdx < 0) return;
        if (!wasBefore) toIdx += 1;
        ids.splice(toIdx, 0, srcTagId);
        const res = await api.reorderTags(ids);
        if (res?.ok && res.tags) {
          state.tags = res.tags;
          renderDrawer();
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
        }
        return;
      }

      ev.preventDefault();
      ev.stopPropagation();

      // Case A: Internal single or multi-selected file cards dragged onto another tag row (cross-tag move!)
      const draggedRels = state.dragCardRelPaths.length
        ? state.dragCardRelPaths.slice()
        : (state.dragCardRelPath ? [state.dragCardRelPath] : []);
      const fromLinkId = state.dragCardFromLinkId;
      const draggedFulls = state.dragCardFullPaths.slice();
      if (draggedRels.length) {
        state.dragCardRelPath = null;
        state.dragCardRelPaths = [];
        state.dragCardFullPaths = [];
        state.dragCardFromLinkId = null;
        if (fromLinkId && draggedFulls.length) {
          // Dragged from a mapped local folder onto a Tuck In tag -> ingest into Tuck In!
          const res = await api.ingestFiles(draggedFulls, targetTagId);
          if (res?.files) {
            state.files = res.files;
            if (res.tags) state.tags = res.tags;
            clearSelection();
            renderDrawer();
            if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
          }
          const n = res?.added?.length || 0;
          const errCount = res?.errors?.length || 0;
          if (res?.ok && n > 0) {
            showToast(targetTagId ? `已将 ${n} 个文件收纳到「${label}」` : `已收纳 ${n} 个文件`);
          } else if (n > 0 && errCount > 0) {
            showToast(`已收纳 ${n} 个文件，另有 ${errCount} 项未完成：${res.errors[0]?.error || '请核对原目录'}`);
          } else if (errCount > 0) {
            showToast(res.errors[0]?.error || '未能收纳该文件');
          }
          return;
        }
        const res = draggedRels.length > 1
          ? await api.assignFilesTag(draggedRels, targetTagId)
          : await api.assignFileTag(draggedRels[0], targetTagId);
        if (res?.ok) {
          state.files = res.files;
          state.tags = res.tags;
          clearSelection();
          renderDrawer();
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
          const n = draggedRels.length > 1 ? (res.movedCount || draggedRels.length) : 1;
          if (n > 1) {
            showToast(targetTagId ? `已将 ${n} 个文件归入「${label}」` : `已清除 ${n} 个文件的标签`);
          } else {
            showToast(targetTagId ? `已归入「${label}」` : '已清除标签');
          }
        }
        return;
      }

      // Case B: External OS files dragged from Desktop / Explorer / Finder / Chat apps
      const paths = extractDroppedFilePaths(ev.dataTransfer);
      if (paths.length) {
        const forcedMode = isCopyOnlyDragSource(ev.dataTransfer) ? 'copy' : undefined;
        const res = await api.ingestFiles(paths, targetTagId, forcedMode);
        if (res?.files) {
          state.files = res.files;
          if (res.tags) state.tags = res.tags;
          renderDrawer();
          openTagArchiveBrowser(targetTagId || '__all__', true, row);
        }
        const n = res?.added?.length || 0;
        const errCount = res?.errors?.length || 0;
        const verb = res?.action === 'copy' ? '复制' : '收纳';
        if (res?.ok && n > 0) {
          showToast(`已${verb} ${n} 个文件到「${label}」`);
        } else if (n > 0 && errCount > 0) {
          showToast(`已${verb} ${n} 个文件，另有 ${errCount} 项未完成：${res.errors[0]?.error || '请核对原目录'}`);
        } else if (errCount > 0) {
          showToast(res.errors[0]?.error || '未能收纳该文件');
        }
      }
    });
  }

  // ============================================================================
  // Perpetual Calendar Helpers (1900-2100 + Built-in Chinese Lunar & Festivals)
  // ============================================================================
  function formatDateKey(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  const LUNAR_DAY_NAMES = [
    '', '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
    '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
    '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十',
  ];
  const SOLAR_FESTIVALS = {
    '01-01': '元旦', '02-14': '情人节', '03-08': '妇女节', '04-05': '清明',
    '05-01': '劳动节', '05-04': '青年节', '06-01': '儿童节', '09-10': '教师节',
    '10-01': '国庆', '12-25': '圣诞',
  };
  const LUNAR_FESTIVALS = {
    '正月-1': '春节', '正月-15': '元宵', '五月-5': '端午', '七月-7': '七夕',
    '七月-15': '中元', '八月-15': '中秋', '九月-9': '重阳', '腊月-8': '腊八',
  };
  let lunarFmt = null;
  try {
    lunarFmt = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { month: 'long', day: 'numeric' });
  } catch {}

  function getLunarLabel(dateObj) {
    const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
    const dd = String(dateObj.getDate()).padStart(2, '0');
    const solarFest = SOLAR_FESTIVALS[`${mm}-${dd}`] || '';
    if (!lunarFmt) return { short: solarFest, full: solarFest, isFestival: !!solarFest };
    try {
      const parts = lunarFmt.formatToParts(dateObj);
      const mVal = parts.find(p => p.type === 'month')?.value || '';
      const dNum = parseInt(parts.find(p => p.type === 'day')?.value || '0', 10);
      const dLabel = LUNAR_DAY_NAMES[dNum] || (dNum ? String(dNum) : '');
      const lunarFest = LUNAR_FESTIVALS[`${mVal}-${dNum}`] || '';
      const fest = lunarFest || solarFest;
      const short = fest || (dNum === 1 ? mVal : dLabel);
      const full = `农历${mVal}${dLabel}${fest ? ' · ' + fest : ''}`;
      return { short, full, isFestival: !!fest };
    } catch {
      return { short: solarFest, full: solarFest, isFestival: !!solarFest };
    }
  }

  function renderCalendarBubbleContent(winEl) {
    const today = new Date();
    const todayKey = formatDateKey(today);
    if (!state.calSelectedDate) state.calSelectedDate = todayKey;

    const year = state.calViewYear || today.getFullYear();
    const month = state.calViewMonth || (today.getMonth() + 1);
    const lang = getLang();
    const showLunar = lang === 'zh-CN' || lang === 'zh-TW';

    // Build 42-cell grid starting on Monday (一..日)
    const firstOfMonth = new Date(year, month - 1, 1);
    const startWeekday = (firstOfMonth.getDay() + 6) % 7; // 0=Mon..6=Sun
    const gridStart = new Date(year, month - 1, 1 - startWeekday);
    const cells = [];
    for (let i = 0; i < 42; i++) {
      const d = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      const key = formatDateKey(d);
      const isCurMonth = d.getMonth() === (month - 1);
      const isToday = key === todayKey;
      const isSel = key === state.calSelectedDate;
      const lunar = showLunar ? getLunarLabel(d) : { short: '', full: '', isFestival: false };
      const todos = Array.isArray(state.calendarTodos?.[key]) ? state.calendarTodos[key] : [];
      const pending = todos.filter(x => !x.done);
      const hasRemind = pending.some(x => !!x.remindTime);
      let dotsHtml = '';
      if (todos.length) {
        dotsHtml = `<span class="cal-day-dots">`
          + (hasRemind ? '<span class="cal-day-dot is-remind"></span>' : '')
          + (pending.length ? '<span class="cal-day-dot"></span>' : '<span class="cal-day-dot is-done"></span>')
          + `</span>`;
      }
      cells.push(`
        <button type="button" class="cal-day-cell ${isCurMonth ? '' : 'is-other-month'} ${isToday ? 'is-today' : ''} ${isSel ? 'is-selected' : ''}" data-cal-date="${key}">
          <span class="cal-day-num">${d.getDate()}</span>
          ${showLunar ? `<span class="cal-day-lunar ${lunar.isFestival ? 'is-festival' : ''}">${escapeHtml(lunar.short)}</span>` : ''}
          ${dotsHtml}
        </button>
      `);
    }

    const selParts = state.calSelectedDate.split('-').map(Number);
    const selDateObj = new Date(selParts[0], (selParts[1] || 1) - 1, selParts[2] || 1);
    const selLunar = showLunar ? getLunarLabel(selDateObj) : { full: '' };
    const weekdays = (lang === 'en')
      ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      : (lang === 'ja' ? ['月', '火', '水', '木', '金', '土', '日']
        : (lang === 'ko' ? ['월', '화', '수', '목', '금', '토', '일']
          : (lang === 'de' ? ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So']
            : (lang === 'es' ? ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom']
              : ['一', '二', '三', '四', '五', '六', '日']))));

    const yearOpts = [];
    for (let y = 1950; y <= 2060; y++) {
      yearOpts.push(`<option value="${y}" ${y === year ? 'selected' : ''}>${y}${lang.startsWith('zh') || lang === 'ja' ? '年' : ''}</option>`);
    }
    const monthOpts = [];
    for (let m = 1; m <= 12; m++) {
      monthOpts.push(`<option value="${m}" ${m === month ? 'selected' : ''}>${m}${lang.startsWith('zh') || lang === 'ja' ? '月' : ''}</option>`);
    }

    const dayTodos = Array.isArray(state.calendarTodos?.[state.calSelectedDate])
      ? state.calendarTodos[state.calSelectedDate]
      : [];
    const doneCount = dayTodos.filter(x => x.done).length;
    const todosHtml = dayTodos.length
      ? dayTodos.map(item => `
          <div class="cal-todo-item ${item.done ? 'is-done' : ''}" data-todo-id="${escapeHtml(item.id)}">
            <button type="button" class="cal-check-btn ${item.done ? 'is-done' : ''}" data-toggle-todo="${escapeHtml(item.id)}" title="${item.done ? '取消完成' : '勾选完成'}">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3.2 8.4 6.6 11.8 12.8 4.6"/>
              </svg>
            </button>
            <span class="cal-todo-text">${escapeHtml(item.text)}</span>
            ${item.remindTime ? `<span class="cal-remind-pill"><svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8.5" r="5.5"/><polyline points="8 5.5 8 8.5 10.2 9.8"/></svg>${escapeHtml(item.remindTime)}</span>` : ''}
            <button type="button" class="cal-todo-del" data-del-todo="${escapeHtml(item.id)}" title="删除">✕</button>
          </div>
        `).join('')
      : `<div class="cal-todo-empty">${escapeHtml(t('calEmptyTodo'))}</div>`;

    const selHeaderText = `${selDateObj.getFullYear()}-${String(selDateObj.getMonth() + 1).padStart(2, '0')}-${String(selDateObj.getDate()).padStart(2, '0')}`;

    winEl.ondragover = null;
    winEl.ondragleave = null;
    winEl.ondrop = null;
    winEl.innerHTML = `
      <div class="tag-browser-head">
        <div class="tag-browser-title">
          <span class="tag-archive-dot is-calendar">${today.getDate()}</span>
          <span class="tag-browser-title-text">${escapeHtml(t('calTitle'))}</span>
          ${selLunar.full ? `<span class="cal-lunar-summary">${escapeHtml(selLunar.full)}</span>` : ''}
        </div>
        <div class="tag-browser-sortbar">
          <button type="button" class="tag-sort-btn" id="btnCalTestRemind" title="立即预览桌面提醒卡片与提示音">${escapeHtml(t('calTestRemind'))}</button>
          <button type="button" class="tag-sort-btn" id="btnCalToday">${escapeHtml(t('calToday'))}</button>
          <button type="button" class="tag-sort-btn" id="btnCloseTagBrowser" title="关闭">✕</button>
        </div>
      </div>
      <div class="cal-layout">
        <div class="cal-top-pane">
          <div class="cal-nav-bar">
            <div class="cal-nav-left">
              <button type="button" class="cal-nav-btn" id="btnCalPrevMonth" title="上个月">‹</button>
              <select id="selCalYear" class="cal-ym-select">${yearOpts.join('')}</select>
              <select id="selCalMonth" class="cal-ym-select">${monthOpts.join('')}</select>
              <button type="button" class="cal-nav-btn" id="btnCalNextMonth" title="下个月">›</button>
            </div>
            <span class="cal-lunar-summary">${escapeHtml(selHeaderText)}</span>
          </div>
          <div class="cal-weekdays">${weekdays.map((w, idx) => `<span class="${idx >= 5 ? 'is-weekend' : ''}">${w}</span>`).join('')}</div>
          <div class="cal-days-grid">${cells.join('')}</div>
        </div>
        <div class="cal-todo-pane">
          <div class="cal-todo-head">
            <div class="cal-todo-date-title">
              <span>${escapeHtml(selHeaderText)} · ${escapeHtml(t('calTodoTitle'))}</span>
            </div>
            <span class="cal-todo-stats">${dayTodos.length ? `${doneCount} / ${dayTodos.length}` : ''}</span>
          </div>
          <form class="cal-add-form" id="calAddForm">
            <input type="text" id="inpCalTodoText" class="cal-todo-input" placeholder="${escapeHtml(t('calTodoPlaceholder'))}" autocomplete="off" />
            <label class="cal-time-wrap" title="可选：设定当天定时提醒时间">
              <span>${escapeHtml(t('calRemindLabel'))}</span>
              <input type="time" id="inpCalRemindTime" class="cal-time-input" />
            </label>
            <button type="submit" class="cal-add-submit">${escapeHtml(t('calAddBtn'))}</button>
          </form>
          <div class="cal-todo-list" id="calTodoList">${todosHtml}</div>
        </div>
      </div>
    `;

    winEl.querySelector('#btnCloseTagBrowser')?.addEventListener('click', closeTagArchiveBrowser);
    winEl.querySelector('#btnCalTestRemind')?.addEventListener('click', async () => {
      await api.testCalendarReminder();
    });
    winEl.querySelector('#btnCalToday')?.addEventListener('click', () => {
      const now = new Date();
      state.calViewYear = now.getFullYear();
      state.calViewMonth = now.getMonth() + 1;
      state.calSelectedDate = formatDateKey(now);
      renderCalendarBubbleContent(winEl);
    });
    winEl.querySelector('#btnCalPrevMonth')?.addEventListener('click', () => {
      if (state.calViewMonth <= 1) { state.calViewYear--; state.calViewMonth = 12; }
      else state.calViewMonth--;
      renderCalendarBubbleContent(winEl);
    });
    winEl.querySelector('#btnCalNextMonth')?.addEventListener('click', () => {
      if (state.calViewMonth >= 12) { state.calViewYear++; state.calViewMonth = 1; }
      else state.calViewMonth++;
      renderCalendarBubbleContent(winEl);
    });
    winEl.querySelector('#selCalYear')?.addEventListener('change', ev => {
      state.calViewYear = Number(ev.target.value) || today.getFullYear();
      renderCalendarBubbleContent(winEl);
    });
    winEl.querySelector('#selCalMonth')?.addEventListener('change', ev => {
      state.calViewMonth = Number(ev.target.value) || (today.getMonth() + 1);
      renderCalendarBubbleContent(winEl);
    });

    winEl.querySelectorAll('[data-cal-date]').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.calDate;
        const [yy, mm] = key.split('-').map(Number);
        state.calSelectedDate = key;
        if (yy && mm) {
          state.calViewYear = yy;
          state.calViewMonth = mm;
        }
        renderCalendarBubbleContent(winEl);
      });
    });

    const todoInp = winEl.querySelector('#inpCalTodoText');
    const timeInp = winEl.querySelector('#inpCalRemindTime');
    for (const el of [todoInp, timeInp]) {
      if (!el) continue;
      el.addEventListener('focus', () => {
        state.inlineEditing = true;
        api.focusOverlay();
        scheduleSyncHitRects();
      });
      el.addEventListener('blur', () => {
        setTimeout(() => {
          const active = document.activeElement;
          if (active !== todoInp && active !== timeInp) {
            state.inlineEditing = false;
            scheduleSyncHitRects();
          }
        }, 80);
      });
    }

    winEl.querySelector('#calAddForm')?.addEventListener('submit', async ev => {
      ev.preventDefault();
      const text = (todoInp?.value || '').trim();
      const remindTime = (timeInp?.value || '').trim();
      if (!text) return;
      const res = await api.addCalendarTodo(state.calSelectedDate, text, remindTime);
      if (res?.ok) {
        state.calendarTodos = res.calendarTodos || state.calendarTodos;
        renderDrawer();
        renderCalendarBubbleContent(winEl);
        winEl.querySelector('#inpCalTodoText')?.focus();
      }
    });

    winEl.querySelectorAll('[data-toggle-todo]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const res = await api.toggleCalendarTodo(state.calSelectedDate, btn.dataset.toggleTodo);
        if (res?.ok) {
          state.calendarTodos = res.calendarTodos || state.calendarTodos;
          renderDrawer();
          renderCalendarBubbleContent(winEl);
        }
      });
    });

    winEl.querySelectorAll('[data-del-todo]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const res = await api.deleteCalendarTodo(state.calSelectedDate, btn.dataset.delTodo);
        if (res?.ok) {
          state.calendarTodos = res.calendarTodos || state.calendarTodos;
          renderDrawer();
          renderCalendarBubbleContent(winEl);
        }
      });
    });

    scheduleSyncHitRects();
  }

  // ============================================================================
  // Everything-Style Instant Full-Disk Global Search Bubble
  // ============================================================================
  function highlightSearchText(text, query) {
    const str = String(text || '');
    const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(tok => tok && !tok.includes('\\') && !tok.includes('/') && !/^[a-z]:$/.test(tok));
    if (!tokens.length) return escapeHtml(str);
    const low = str.toLowerCase();
    const ranges = [];
    for (const tok of tokens) {
      let from = 0;
      while (from < low.length) {
        const idx = low.indexOf(tok, from);
        if (idx < 0) break;
        ranges.push([idx, idx + tok.length]);
        from = idx + tok.length;
      }
    }
    if (!ranges.length) return escapeHtml(str);
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [ranges[0]];
    for (let i = 1; i < ranges.length; i++) {
      const prev = merged[merged.length - 1];
      if (ranges[i][0] <= prev[1]) prev[1] = Math.max(prev[1], ranges[i][1]);
      else merged.push(ranges[i]);
    }
    let out = '';
    let pos = 0;
    for (const [s, e] of merged) {
      if (s > pos) out += escapeHtml(str.slice(pos, s));
      out += `<mark class="gs-hl">${escapeHtml(str.slice(s, e))}</mark>`;
      pos = e;
    }
    if (pos < str.length) out += escapeHtml(str.slice(pos));
    return out;
  }

  function formatSearchIndexStatusText(st) {
    if (!st) return '';
    const count = Number(st.indexing ? (st.stagingCount || st.totalCount) : st.totalCount) || 0;
    const countStr = count.toLocaleString();
    const drivesStr = Array.isArray(st.drives) && st.drives.length ? st.drives.map(d => d.replace(/\\$/, '')).join(' ') + ' · ' : '';
    if (st.indexing) {
      return `<span class="gs-indexing-dot"></span>${drivesStr}${escapeHtml(t('searchIndexing'))} ${countStr}...`;
    }
    return `${drivesStr}${escapeHtml(t('searchIndexed', { n: countStr }))}`;
  }

  function openGlobalSearchContextMenu(ev, item) {
    ev.preventDefault();
    ev.stopPropagation();
    const old = document.getElementById('ctxMenu');
    if (old) old.remove();

    const menu = document.createElement('div');
    menu.id = 'ctxMenu';
    menu.className = 'ctx-menu';
    menu.innerHTML = `
      <button class="ctx-item" data-gs-act="open">${escapeHtml(t('open'))}</button>
      <button class="ctx-item" data-gs-act="reveal">在资源管理器中定位</button>
      ${item.category !== 'app' ? '<button class="ctx-item" data-gs-act="quicklook">快速预览（空格）</button>' : ''}
      <button class="ctx-item" data-gs-act="copypath">复制完整路径</button>
      ${!item.inVault ? `<div class="ctx-sep"></div><button class="ctx-item" data-gs-act="ingest">${escapeHtml(t('searchAddToVault'))}</button>` : ''}
    `;
    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 176;
    const mh = menu.offsetHeight || 160;
    menu.style.left = `${Math.max(8, Math.min(window.innerWidth - mw - 8, ev.clientX))}px`;
    menu.style.top = `${Math.max(8, Math.min(window.innerHeight - mh - 8, ev.clientY))}px`;

    menu.querySelectorAll('[data-gs-act]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.gsAct;
        menu.remove();
        scheduleSyncHitRects();
        if (act === 'open') await api.openFile(item.fullPath);
        else if (act === 'reveal') await api.revealFile(item.fullPath);
        else if (act === 'quicklook') openQuickLook(item, state.globalSearchItems);
        else if (act === 'copypath') {
          await api.copyPath(item.fullPath);
          showToast('已复制完整路径');
        } else if (act === 'ingest') {
          const res = await api.ingestFiles([item.fullPath], null, 'copy');
          if (res?.files) {
            state.files = res.files;
            if (res.tags) state.tags = res.tags;
            renderDrawer();
            runGlobalSearchNow();
          }
          if (res?.ok && res?.added?.length) {
            showToast(`已复制「${item.name}」到 Tuck In 收纳箱`);
          } else if (res?.errors?.length) {
            showToast(res.errors[0]?.error || `复制「${item.name}」失败`);
          }
        }
      });
    });

    const onOutside = e => {
      if (!menu.contains(e.target)) {
        menu.remove();
        window.removeEventListener('mousedown', onOutside, true);
        scheduleSyncHitRects();
      }
    };
    setTimeout(() => window.addEventListener('mousedown', onOutside, true), 10);
    scheduleSyncHitRects();
  }

  function renderGlobalSearchResultsOnly(winEl) {
    if (!winEl) return;
    const listEl = winEl.querySelector('#gsResultsBody');
    const statsEl = winEl.querySelector('#gsHeadStats');
    const idxEl = winEl.querySelector('#gsIndexStatus');
    if (!listEl) return;

    const items = state.globalSearchItems || [];
    if (statsEl) {
      const more = state.globalSearchTotal > items.length ? `（显示前 ${items.length}）` : '';
      statsEl.textContent = `${state.globalSearchTotal.toLocaleString()} ${t('countUnit')}${more} · ${state.globalSearchElapsedMs}ms`;
    }
    if (idxEl) {
      idxEl.innerHTML = formatSearchIndexStatusText(state.globalSearchStatus);
    }

    if (state.globalSearchSelectedIdx >= items.length) {
      state.globalSearchSelectedIdx = Math.max(0, items.length - 1);
    }

    if (!items.length) {
      listEl.innerHTML = `<div class="gs-empty">${escapeHtml(t('searchEmpty'))}</div>`;
      return;
    }

    const q = state.searchQuery;
    listEl.innerHTML = items.map((item, idx) => {
      const tag = item.tagId ? getTagById(item.tagId) : null;
      const badgeHtml = item.inVault
        ? `<span class="gs-vault-badge"><span class="gs-vault-dot" style="background:${tag ? tag.color : '#888'}"></span>${escapeHtml(tag ? tagLabel(tag) : 'Tuck In')}</span>`
        : '';
      const iconHtml = item.isDirectory
        ? `<span class="gs-icon is-folder"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.5h5.3A1.2 1.2 0 0 1 14 5.7v6.1A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z"/></svg></span>`
        : `<span class="gs-icon">${escapeHtml((item.ext || 'FILE').slice(0, 4))}</span>`;
      return `
        <div class="gs-row ${idx === state.globalSearchSelectedIdx ? 'is-active' : ''}" data-gs-idx="${idx}" draggable="true" title="${escapeHtml(item.fullPath)}">
          ${iconHtml}
          <div class="gs-main">
            <div class="gs-name-line">
              <span class="gs-name">${highlightSearchText(item.name, q)}</span>
              ${badgeHtml}
            </div>
            <div class="gs-path">${escapeHtml(item.dir)}</div>
          </div>
          <span class="gs-size">${item.isDirectory ? escapeHtml(t('folder')) : (item.size >= 0 ? escapeHtml(formatBytes(item.size)) : '—')}</span>
          <span class="gs-mtime">${item.mtimeMs ? escapeHtml(formatDateShort(item.mtimeMs)) : ''}</span>
          <div class="gs-actions">
            ${item.category !== 'app' ? `<button type="button" class="gs-act-btn" data-gs-preview="${idx}" title="快速预览">预览</button>` : ''}
            <button type="button" class="gs-act-btn" data-gs-reveal="${idx}" title="在资源管理器中定位">${escapeHtml(t('reveal'))}</button>
            <button type="button" class="gs-act-btn" data-gs-open="${idx}" title="打开">${escapeHtml(t('open'))}</button>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('.gs-row').forEach(row => {
      const idx = Number(row.dataset.gsIdx);
      const item = items[idx];
      if (!item) return;

      row.addEventListener('click', ev => {
        if (ev.target.closest('button')) return;
        state.globalSearchSelectedIdx = idx;
        listEl.querySelectorAll('.gs-row').forEach(r => r.classList.toggle('is-active', Number(r.dataset.gsIdx) === idx));
      });
      row.addEventListener('dblclick', ev => {
        if (ev.target.closest('button')) return;
        api.openFile(item.fullPath);
      });
      row.addEventListener('contextmenu', ev => openGlobalSearchContextMenu(ev, item));
      row.addEventListener('dragstart', ev => {
        ev.preventDefault();
        api.startDrag(item.fullPath, { hideWhileDragging: false });
      });
    });

    listEl.querySelectorAll('[data-gs-open]').forEach(btn => {
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        const it = items[Number(btn.dataset.gsOpen)];
        if (it) api.openFile(it.fullPath);
      });
    });
    listEl.querySelectorAll('[data-gs-reveal]').forEach(btn => {
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        const it = items[Number(btn.dataset.gsReveal)];
        if (it) api.revealFile(it.fullPath);
      });
    });
    listEl.querySelectorAll('[data-gs-preview]').forEach(btn => {
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        const it = items[Number(btn.dataset.gsPreview)];
        if (it) openQuickLook(it, items);
      });
    });
  }

  function renderGlobalSearchBubble(winEl) {
    const filters = [
      { id: 'all', label: t('searchAll') },
      { id: 'folder', label: t('searchFolders') },
      { id: 'doc', label: t('searchDocs') },
      { id: 'image', label: t('searchImages') },
      { id: 'video', label: t('searchVideos') },
      { id: 'audio', label: t('searchAudio') },
      { id: 'app', label: t('searchApps') },
    ];
    winEl.ondragover = null;
    winEl.ondragleave = null;
    winEl.ondrop = null;
    winEl.innerHTML = `
      <div class="tag-browser-head">
        <div class="tag-browser-title">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" style="color:#d4d4d4;flex-shrink:0;">
            <circle cx="7" cy="7" r="4.6"/><path d="M10.8 10.8 14 14" stroke-linecap="round"/>
          </svg>
          <span class="tag-browser-title-text">${escapeHtml(t('searchTitle'))}</span>
          <span class="tag-browser-count" id="gsHeadStats">0ms</span>
        </div>
        <div class="tag-browser-sortbar">
          <button type="button" class="tag-sort-btn" id="btnGsReindex" title="后台重新扫描本机各磁盘索引">${escapeHtml(t('searchReindex'))}</button>
          <button type="button" class="tag-sort-btn" id="btnCloseTagBrowser" title="关闭">✕</button>
        </div>
      </div>
      <div class="gs-filter-bar">
        <div class="gs-filter-pills">
          ${filters.map(f => `<button type="button" class="gs-pill ${state.globalSearchFilter === f.id ? 'active' : ''}" data-gs-filter="${f.id}">${escapeHtml(f.label)}</button>`).join('')}
        </div>
        <span class="gs-meta-status" id="gsIndexStatus">${formatSearchIndexStatusText(state.globalSearchStatus)}</span>
      </div>
      <div class="gs-results-body" id="gsResultsBody"></div>
      <div class="tag-browser-foot">
        <span class="foot-hint-text">${escapeHtml(t('searchFootHint'))}</span>
      </div>
    `;

    winEl.querySelector('#btnCloseTagBrowser')?.addEventListener('click', () => {
      drawerSearch.value = '';
      state.searchQuery = '';
      btnClearSearch.style.display = 'none';
      closeTagArchiveBrowser();
    });
    winEl.querySelector('#btnGsReindex')?.addEventListener('click', async () => {
      const st = await api.rebuildSearchIndex();
      if (st) state.globalSearchStatus = st;
      const idxEl = winEl.querySelector('#gsIndexStatus');
      if (idxEl) idxEl.innerHTML = formatSearchIndexStatusText(state.globalSearchStatus);
      showToast('已启动后台全盘索引刷新');
    });
    winEl.querySelectorAll('[data-gs-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.globalSearchFilter = btn.dataset.gsFilter || 'all';
        state.globalSearchSelectedIdx = 0;
        winEl.querySelectorAll('[data-gs-filter]').forEach(b => b.classList.toggle('active', b === btn));
        runGlobalSearchNow();
      });
    });

    renderGlobalSearchResultsOnly(winEl);
    scheduleSyncHitRects();
  }

  async function runGlobalSearchNow() {
    const q = state.searchQuery.trim();
    const seq = ++state.globalSearchReqSeq;
    if (!q) {
      state.globalSearchItems = [];
      state.globalSearchTotal = 0;
      return;
    }
    const res = await api.globalSearch(q, state.globalSearchFilter, 120);
    if (seq !== state.globalSearchReqSeq) return; // stale response
    state.globalSearchItems = Array.isArray(res?.items) ? res.items : [];
    state.globalSearchTotal = Number(res?.totalMatched) || 0;
    state.globalSearchElapsedMs = Number(res?.elapsedMs) || 0;
    if (res?.status) state.globalSearchStatus = res.status;
    state.globalSearchSelectedIdx = 0;
    if (state.activeTagId === '__search__') {
      const winEl = document.querySelector('#tagArchiveBrowser .tag-browser-win');
      if (winEl && winEl.querySelector('#gsResultsBody')) {
        renderGlobalSearchResultsOnly(winEl);
      } else if (winEl) {
        renderGlobalSearchBubble(winEl);
      }
    }
  }

  // ============================================================================
  // Floating Magnetic Bubble File Browser
  // ============================================================================
  function openTagArchiveBrowser(viewId, keepSort = false, anchorRowEl = null) {
    const isAll = viewId === '__all__';
    const isUntagged = viewId === '__untagged__';
    const isCalendar = viewId === '__calendar__';
    const isSearch = viewId === '__search__';
    const isWebsites = viewId === '__websites__';
    const isLinked = isLinkedViewId(viewId);
    const linkId = isLinked ? getLinkIdFromView(viewId) : null;
    const linkedFolder = isLinked ? getLinkedFolderById(linkId) : null;
    const tag = (!isAll && !isUntagged && !isCalendar && !isSearch && !isWebsites && !isLinked) ? getTagById(viewId) : null;
    if (!isAll && !isUntagged && !isCalendar && !isSearch && !isWebsites && !linkedFolder && !tag) return;

    state.activeTagId = viewId;
    if (!keepSort) {
      state.sortBy = (isAll || isUntagged || isLinked) ? 'time' : 'custom';
      state.sortAsc = state.sortBy === 'time' ? false : true;
    }

    document.querySelectorAll('.tag-archive-row').forEach(el => {
      el.classList.toggle('active-tag', el.dataset.tid === viewId);
    });

    let bubble = document.getElementById('tagArchiveBrowser');
    const isNew = !bubble;
    if (!bubble) {
      bubble = document.createElement('div');
      bubble.id = 'tagArchiveBrowser';
      bubble.className = 'tag-browser-bubble';
      bubble.innerHTML = `
        <svg class="tag-bubble-shape" aria-hidden="true">
          <path class="tag-bubble-shape-path" fill="rgba(26, 26, 26, 0.96)" stroke="rgba(255, 255, 255, 0.14)" stroke-width="1"/>
        </svg>
        <div class="tag-browser-win"></div>
        <div class="bubble-resize-handle side-right" id="bubbleResizeHandle" title="左右拖动调整浮窗宽度（双击恢复默认）"></div>
        <div class="bubble-resize-handle side-left" id="bubbleResizeHandleLeft" title="左右拖动调整浮窗宽度（双击恢复默认）" style="display:none;"></div>
        <div class="bubble-resize-handle side-bottom" id="bubbleResizeHandleBottom" title="上下拖动调整浮窗高度（双击恢复默认）" style="display:none;"></div>
      `;
      document.body.appendChild(bubble);
    }

    // Geometry: dock neatly next to the drawer's FINAL resting edge (left / right / top)
    // (never use mid-slide getBoundingClientRect() on sliding axis, which causes overlap on fast hover!)
    const edge = state.settings?.dockEdge || 'left';
    // Guard against mid-resize transient viewport sizes when expanding from the collapsed 10x128 edge strip
    const viewW = window.innerWidth >= 480 ? window.innerWidth : (window.screen?.availWidth || 1280);
    const viewH = window.innerHeight >= 360 ? window.innerHeight : (window.screen?.availHeight || 720);
    const rowEl = anchorRowEl || (isSearch ? (drawerSearch.closest('.drawer-search-wrap') || drawerSearch) : document.querySelector(`.tag-archive-row[data-tid="${CSS.escape(viewId)}"]`));
    const rowRect = rowEl ? rowEl.getBoundingClientRect() : { left: 240, top: 140, width: 90, height: 34 };
    const beakW = 18;
    const savedW = Number(state.settings?.bubbleWidth) || 0;
    const savedTopW = Number(state.settings?.topBubbleWidth) || 0;
    const savedTopH = Number(state.settings?.topBubbleHeight) || 0;

    let dockLeft = 306;
    let dockTop = 22;
    let bW = 920;
    let bH = Math.max(460, viewH - 44);
    let minW = 460;
    let maxW = 1020;
    let maxH = Math.max(460, viewH - 44);
    let targetBeakPos = 120;

    if (edge === 'right') {
      const drawerW = edgeDrawer.offsetWidth || 274;
      const drawerRestingLeft = viewW - 10 - drawerW;
      const availW = Math.max(320, drawerRestingLeft - beakW - 4 - 16);
      maxW = availW;
      minW = Math.min(460, maxW);
      bW = savedW > 0 ? Math.max(minW, Math.min(maxW, savedW)) : Math.min(1080, maxW);
      bH = Math.max(460, viewH - 44);
      dockLeft = Math.max(8, Math.round(drawerRestingLeft - beakW - 4 - bW));
      dockTop = Math.round((viewH - bH) / 2);
      const rowCenterY = rowRect.top + rowRect.height / 2;
      targetBeakPos = Math.max(64, Math.min(bH - 64, Math.round(rowCenterY - dockTop)));
    } else if (edge === 'top') {
      const drawerH = edgeDrawer.offsetHeight || 112;
      const drawerW = edgeDrawer.offsetWidth >= 480 ? edgeDrawer.offsetWidth : (viewW - 20);
      const drawerRestingBottom = 10 + drawerH;
      // Flush 1:1 width alignment with the top bar while never overflowing narrow viewports
      const availW = Math.max(320, Math.min(viewW - 20, drawerW));
      maxW = availW;
      minW = Math.min(460, maxW);
      bW = savedTopW > 0 ? Math.max(minW, Math.min(maxW, savedTopW)) : maxW;
      maxH = Math.max(360, viewH - drawerRestingBottom - beakW - 18);
      const defaultTopH = Math.max(360, Math.min(maxH, Math.round(maxH * 0.84)));
      bH = savedTopH > 0 ? Math.max(360, Math.min(maxH, savedTopH)) : defaultTopH;
      dockLeft = Math.max(8, Math.round((viewW - bW) / 2));
      dockTop = Math.round(drawerRestingBottom + beakW + 4);
      const rowCenterX = rowRect.left + rowRect.width / 2;
      targetBeakPos = Math.max(64, Math.min(bW - 64, Math.round(rowCenterX - dockLeft)));
    } else {
      const drawerW = edgeDrawer.offsetWidth || 274;
      const drawerRestingRight = 10 + drawerW;
      const dockLeftBase = Math.round(drawerRestingRight + beakW + 4);
      const availW = Math.max(320, viewW - dockLeftBase - 16);
      maxW = availW;
      minW = Math.min(460, maxW);
      bW = savedW > 0 ? Math.max(minW, Math.min(maxW, savedW)) : Math.min(1080, maxW);
      dockLeft = Math.max(8, Math.min(dockLeftBase, viewW - bW - 8));
      bH = Math.max(460, viewH - 44);
      dockTop = Math.round((viewH - bH) / 2);
      const rowCenterY = rowRect.top + rowRect.height / 2;
      targetBeakPos = Math.max(64, Math.min(bH - 64, Math.round(rowCenterY - dockTop)));
    }

    bubble.style.width = `${bW}px`;
    bubble.style.height = `${bH}px`;
    bubble.style.left = `${dockLeft}px`;
    bubble.style.top = `${dockTop}px`;
    bubble.classList.toggle('is-narrow-bubble', bW < 640);
    bubble._curW = bW;
    bubble._curH = bH;

    // Helper to redraw unified SVG bubble shape during live resizing
    const redrawBubbleShape = (curW, curH) => {
      const svg = bubble.querySelector('.tag-bubble-shape');
      const pth = bubble.querySelector('.tag-bubble-shape-path');
      if (!svg || !pth) return;
      if (edge === 'top') {
        svg.setAttribute('viewBox', `0 0 ${curW} ${curH + beakW}`);
        svg.style.width = `${curW}px`;
        svg.style.height = `${curH + beakW}px`;
      } else {
        svg.setAttribute('viewBox', `0 0 ${curW + beakW} ${curH}`);
        svg.style.width = `${curW + beakW}px`;
        svg.style.height = `${curH}px`;
      }
      pth.setAttribute('d', buildUnifiedTagBubblePath(curW, curH, bubble._beakPos ?? targetBeakPos, beakW, edge));
    };

    // Bind width resize handles (both left & right sides in top mode, outer edge in left/right modes)
    const resizeHandle = bubble.querySelector('#bubbleResizeHandle');
    const resizeHandleLeft = bubble.querySelector('#bubbleResizeHandleLeft');
    const resizeHandleBottom = bubble.querySelector('#bubbleResizeHandleBottom');

    const bindWidthHandle = (handleEl, sideSign) => {
      if (!handleEl) return;
      handleEl.ondblclick = async ev => {
        ev.stopPropagation();
        if (edge === 'top') await patchSetting({ topBubbleWidth: 0, topBubbleHeight: 0 });
        else await patchSetting({ bubbleWidth: 0 });
        if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
        showToast('浮窗尺寸已恢复默认');
      };
      handleEl.onmousedown = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        const startX = ev.clientX;
        const startW = bubble._curW || bW;
        const curH = bubble._curH || bH;
        const drawerW = edgeDrawer.offsetWidth || 274;
        const drawerRightAnchor = window.innerWidth - 10 - drawerW - beakW - 4;
        let latestW = startW;
        state.inlineEditing = true;
        handleEl.classList.add('resizing');
        scheduleSyncHitRects();

        const onMove = me => {
          const dx = me.clientX - startX;
          let nextW = startW;
          if (edge === 'right') nextW = startW - dx;
          else if (edge === 'top') nextW = startW + dx * 2 * sideSign;
          else nextW = startW + dx;
          nextW = Math.round(Math.max(minW, Math.min(maxW, nextW)));
          latestW = nextW;
          bubble._curW = nextW;
          bubble.style.width = `${nextW}px`;
          bubble.classList.toggle('is-narrow-bubble', nextW < 640);
          if (edge === 'right') {
            bubble.style.left = `${Math.max(8, Math.round(drawerRightAnchor - nextW))}px`;
          } else if (edge === 'top') {
            const nextLeft = Math.max(8, Math.round((window.innerWidth - nextW) / 2));
            bubble.style.left = `${nextLeft}px`;
            const curRow = document.querySelector(`.tag-archive-row[data-tid="${CSS.escape(state.activeTagId || viewId)}"]`);
            if (curRow) {
              const cr = curRow.getBoundingClientRect();
              bubble._beakPos = Math.max(64, Math.min(nextW - 64, Math.round(cr.left + cr.width / 2 - nextLeft)));
            }
          }
          redrawBubbleShape(nextW, curH);
          scheduleSyncHitRects();
        };

        const onUp = async () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          handleEl.classList.remove('resizing');
          state.inlineEditing = false;
          if (latestW !== startW) {
            const patch = edge === 'top' ? { topBubbleWidth: latestW } : { bubbleWidth: latestW };
            const nextSettings = await api.updateSettings(patch);
            state.settings = nextSettings;
          }
          scheduleSyncHitRects();
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      };
    };

    if (resizeHandle) {
      resizeHandle.classList.toggle('side-left', edge === 'right');
      resizeHandle.classList.toggle('side-right', edge !== 'right');
      bindWidthHandle(resizeHandle, 1);
    }
    if (resizeHandleLeft) {
      resizeHandleLeft.style.display = edge === 'top' ? '' : 'none';
      if (edge === 'top') bindWidthHandle(resizeHandleLeft, -1);
    }
    if (resizeHandleBottom) {
      resizeHandleBottom.style.display = edge === 'top' ? '' : 'none';
      if (edge === 'top') {
        resizeHandleBottom.ondblclick = async ev => {
          ev.stopPropagation();
          await patchSetting({ topBubbleWidth: 0, topBubbleHeight: 0 });
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
          showToast('浮窗尺寸已恢复默认');
        };
        resizeHandleBottom.onmousedown = ev => {
          ev.preventDefault();
          ev.stopPropagation();
          const startY = ev.clientY;
          const startH = bubble._curH || bH;
          const curW = bubble._curW || bW;
          let latestH = startH;
          state.inlineEditing = true;
          resizeHandleBottom.classList.add('resizing');
          scheduleSyncHitRects();

          const onMove = me => {
            const dy = me.clientY - startY;
            const nextH = Math.round(Math.max(360, Math.min(maxH, startH + dy)));
            latestH = nextH;
            bubble._curH = nextH;
            bubble.style.height = `${nextH}px`;
            redrawBubbleShape(curW, nextH);
            scheduleSyncHitRects();
          };
          const onUp = async () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            resizeHandleBottom.classList.remove('resizing');
            state.inlineEditing = false;
            if (latestH !== startH) {
              const nextSettings = await api.updateSettings({ topBubbleHeight: latestH });
              state.settings = nextSettings;
            }
            scheduleSyncHitRects();
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        };
      }
    }

    const shapeSvg = bubble.querySelector('.tag-bubble-shape');
    const shapePath = bubble.querySelector('.tag-bubble-shape-path');

    if (shapeSvg && shapePath) {
      const edgeChanged = bubble._edge && bubble._edge !== edge;
      bubble._edge = edge;
      if (edge === 'top') {
        shapeSvg.setAttribute('viewBox', `0 0 ${bW} ${bH + beakW}`);
        shapeSvg.style.width = `${bW}px`;
        shapeSvg.style.height = `${bH + beakW}px`;
        shapeSvg.style.left = '0px';
        shapeSvg.style.top = `-${beakW}px`;
      } else if (edge === 'right') {
        shapeSvg.setAttribute('viewBox', `0 0 ${bW + beakW} ${bH}`);
        shapeSvg.style.width = `${bW + beakW}px`;
        shapeSvg.style.height = `${bH}px`;
        shapeSvg.style.left = '0px';
        shapeSvg.style.top = '0px';
      } else {
        shapeSvg.setAttribute('viewBox', `0 0 ${bW + beakW} ${bH}`);
        shapeSvg.style.width = `${bW + beakW}px`;
        shapeSvg.style.height = `${bH}px`;
        shapeSvg.style.left = `-${beakW}px`;
        shapeSvg.style.top = '0px';
      }

      if (isNew || edgeChanged || typeof bubble._beakPos !== 'number') {
        bubble._beakPos = targetBeakPos;
        shapePath.setAttribute('d', buildUnifiedTagBubblePath(bW, bH, targetBeakPos, beakW, edge));
      } else {
        bubble._targetBeakPos = targetBeakPos;
        if (!bubble._beakRaf) {
          const step = () => {
            if (!bubble.isConnected) { bubble._beakRaf = 0; return; }
            const diff = (bubble._targetBeakPos ?? targetBeakPos) - bubble._beakPos;
            if (Math.abs(diff) < 0.4) {
              bubble._beakPos = bubble._targetBeakPos ?? targetBeakPos;
              shapePath.setAttribute('d', buildUnifiedTagBubblePath(bW, bH, bubble._beakPos, beakW, edge));
              bubble._beakRaf = 0;
              return;
            }
            bubble._beakPos += diff * 0.24;
            shapePath.setAttribute('d', buildUnifiedTagBubblePath(bW, bH, bubble._beakPos, beakW, edge));
            bubble._beakRaf = requestAnimationFrame(step);
          };
          bubble._beakRaf = requestAnimationFrame(step);
        }
      }
    }

    if (isNew) {
      bubble.style.opacity = '0';
      bubble.style.transform = edge === 'right'
        ? 'translateX(10px) scale(0.985)'
        : edge === 'top'
          ? 'translateY(-10px) scale(0.985)'
          : 'translateX(-10px) scale(0.985)';
      requestAnimationFrame(() => {
        bubble.style.opacity = '1';
        bubble.style.transform = 'translate(0, 0) scale(1)';
      });
    }

    const winEl = bubble.querySelector('.tag-browser-win');
    if (isCalendar) {
      if (!state.calSelectedDate) state.calSelectedDate = formatDateKey(new Date());
      renderCalendarBubbleContent(winEl);
      return;
    }
    if (isSearch) {
      renderGlobalSearchBubble(winEl);
      runGlobalSearchNow();
      return;
    }
    if (isWebsites && webUI) {
      clearSelection();
      state.visibleFiles = [];
      webUI.renderBubble(winEl);
      return;
    }

    const titleText = isLinked ? linkedFolder.name : (isAll ? t('allFilesTitle') : (isUntagged ? t('untaggedTitle') : tagLabel(tag)));
    const dropTagId = tag ? tag.id : null;

    // External drag-in right onto the open bubble
    winEl.dataset.dropHint = isLinked ? `松手即可放入本地目录「${titleText}」` : `松手即可收纳到「${titleText}」`;
    winEl.ondragover = ev => {
      if (state.dragCardRelPath) return;
      ev.preventDefault();
      const preferred = state.settings?.dropAction === 'copy' ? 'copy' : 'move';
      ev.dataTransfer.dropEffect = resolveSafeDropEffect(ev.dataTransfer, preferred);
      winEl.classList.add('drop-active');
    };
    winEl.ondragleave = ev => {
      if (!winEl.contains(ev.relatedTarget)) winEl.classList.remove('drop-active');
    };
    winEl.ondrop = async ev => {
      winEl.classList.remove('drop-active');
      if (state.dragCardRelPath) return;
      ev.preventDefault();
      ev.stopPropagation();
      const paths = extractDroppedFilePaths(ev.dataTransfer);
      if (!paths.length) return;
      const forcedMode = isCopyOnlyDragSource(ev.dataTransfer) ? 'copy' : undefined;
      if (isLinked && linkId) {
        const curSub = state.linkedSubRelById[linkId] || '';
        const res = await api.ingestIntoLinkedFolder(linkId, curSub, paths, forcedMode);
        if (res?.ok) {
          state.linkedFolders = res.linkedFolders || state.linkedFolders;
          state.linkedFilesCache.set(linkId, { subRel: curSub, currentDir: res.currentDir, files: res.files || [] });
          renderDrawer();
          openTagArchiveBrowser(viewId, true);
          if (res.added?.length) showToast(`已放入 ${res.added.length} 个文件到「${titleText}」`);
        }
        return;
      }
      const res = await api.ingestFiles(paths, dropTagId, forcedMode);
      if (res?.files) {
        state.files = res.files;
        if (res.tags) state.tags = res.tags;
        renderDrawer();
        openTagArchiveBrowser(viewId, true);
      }
      const n = res?.added?.length || 0;
      const errCount = res?.errors?.length || 0;
      const verb = res?.action === 'copy' ? '复制' : '收纳';
      if (res?.ok && n > 0) {
        showToast(`已${verb} ${n} 个文件到「${titleText}」`);
      } else if (n > 0 && errCount > 0) {
        showToast(`已${verb} ${n} 个文件，另有 ${errCount} 项未完成：${res.errors[0]?.error || '请核对原目录'}`);
      } else if (errCount > 0) {
        showToast(res.errors[0]?.error || '未能收纳该文件');
      }
    };

    const sortDefs = [
      { key: 'name', label: t('sortName') },
      { key: 'time', label: t('sortTime') },
      { key: 'size', label: t('sortSize') },
      { key: 'category', label: t('sortCategory') },
    ];

    const viewDefs = [
      {
        key: 'large',
        label: t('viewLarge'),
        title: t('viewLarge'),
        icon: `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2" width="5.2" height="5.2" rx="1"/><rect x="8.8" y="2" width="5.2" height="5.2" rx="1"/><rect x="2" y="8.8" width="5.2" height="5.2" rx="1"/><rect x="8.8" y="8.8" width="5.2" height="5.2" rx="1"/></svg>`,
      },
      {
        key: 'small',
        label: t('viewSmall'),
        title: t('viewSmall'),
        icon: `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"><rect x="1.8" y="1.8" width="3.2" height="3.2" rx="0.7"/><rect x="6.4" y="1.8" width="3.2" height="3.2" rx="0.7"/><rect x="11" y="1.8" width="3.2" height="3.2" rx="0.7"/><rect x="1.8" y="6.4" width="3.2" height="3.2" rx="0.7"/><rect x="6.4" y="6.4" width="3.2" height="3.2" rx="0.7"/><rect x="11" y="6.4" width="3.2" height="3.2" rx="0.7"/><rect x="1.8" y="11" width="3.2" height="3.2" rx="0.7"/><rect x="6.4" y="11" width="3.2" height="3.2" rx="0.7"/><rect x="11" y="11" width="3.2" height="3.2" rx="0.7"/></svg>`,
      },
      {
        key: 'list',
        label: t('viewList'),
        title: t('viewList'),
        icon: `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"><line x1="2.2" y1="4" x2="13.8" y2="4"/><line x1="2.2" y1="8" x2="13.8" y2="8"/><line x1="2.2" y1="12" x2="13.8" y2="12"/></svg>`,
      },
    ];

    const getViewModeKey = () => {
      if (!isLinked || !linkId) return viewId;
      const normSub = String(state.linkedSubRelById[linkId] || '')
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      return normSub ? `${viewId}/${normSub.toLowerCase()}` : viewId;
    };

    const getViewModeFor = vid => {
      const m = state.settings?.viewModes?.[vid];
      return (m === 'large' || m === 'small' || m === 'list') ? m : (state.settings?.viewMode || 'small');
    };

    const renderInner = () => {
      stopInlineMedia();
      const viewMode = getViewModeFor(getViewModeKey());
      const isListMode = viewMode === 'list';
      const files = getFilesForView(viewId).slice();
      const orderList = tag && Array.isArray(tag.order) ? tag.order : [];
      const dir = state.sortAsc ? 1 : -1;

      if (state.sortBy === 'custom' && tag) {
        files.sort((a, b) => {
          const ia = orderList.indexOf(a.relPath);
          const ib = orderList.indexOf(b.relPath);
          if (ia >= 0 && ib >= 0) return ia - ib;
          if (ia >= 0) return -1;
          if (ib >= 0) return 1;
          return (b.addedAt || b.mtimeMs) - (a.addedAt || a.mtimeMs);
        });
      } else if (state.sortBy === 'name') {
        files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') * dir);
      } else if (state.sortBy === 'time') {
        files.sort((a, b) => ((a.mtimeMs || 0) - (b.mtimeMs || 0)) * dir);
      } else if (state.sortBy === 'size') {
        files.sort((a, b) => ((a.size || 0) - (b.size || 0)) * dir);
      } else if (state.sortBy === 'category') {
        files.sort((a, b) => a.categoryLabel.localeCompare(b.categoryLabel, 'zh-CN') * dir);
      }

      state.visibleFiles = files;
      // Prune selection to items actually present in this view
      const visibleSet = new Set(files.map(f => f.relPath));
      for (const r of [...state.selectedRelPaths]) {
        if (!visibleSet.has(r)) state.selectedRelPaths.delete(r);
      }
      if (state.selectedRelPath && !visibleSet.has(state.selectedRelPath)) {
        state.selectedRelPath = state.selectedRelPaths.size ? [...state.selectedRelPaths][state.selectedRelPaths.size - 1] : null;
      }
      const totalSize = files.reduce((acc, f) => acc + (f.size || 0), 0);
      const isAppGrid = (viewId === 'tag_indigo') || (files.length > 0 && files.filter(f => f.category === 'app' || f.isAppFolder).length >= files.length * 0.6);

      const viewBtnsHtml = `
        <div class="view-mode-group" role="group" aria-label="预览方式">
          ${viewDefs.map(vd => `
            <button type="button" class="view-mode-btn ${viewMode === vd.key ? 'active' : ''}" data-view="${vd.key}" title="${vd.title}">
              ${vd.icon}<span>${vd.label}</span>
            </button>
          `).join('')}
        </div>
        <span class="sortbar-sep" aria-hidden="true"></span>
      `;

      const sortBtnsHtml = sortDefs.map(sd => `
        <button type="button" class="tag-sort-btn ${state.sortBy === sd.key ? 'active' : ''}" data-sort="${sd.key}">
          ${sd.label}${state.sortBy === sd.key ? (state.sortAsc ? ' ↑' : ' ↓') : ''}
        </button>
      `).join('');

      const dotBadgeHtml = isLinked
        ? `<span class="tag-archive-dot is-linked"><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 4.2a1.2 1.2 0 0 1 1.2-1.2h3.2l1.4 1.5h5.4a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3a1.2 1.2 0 0 1-1.2-1.2V4.2Z"/></svg></span>`
        : tag
          ? `<span class="tag-archive-dot" style="background:${escapeHtml(tag.color)};"></span>`
          : isUntagged
            ? `<span class="tag-archive-dot is-untagged"></span>`
            : `<span class="tag-archive-dot is-all"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2.2" y="2.2" width="4.6" height="4.6" rx="1"/><rect x="9.2" y="2.2" width="4.6" height="4.6" rx="1"/><rect x="2.2" y="9.2" width="4.6" height="4.6" rx="1"/><rect x="9.2" y="9.2" width="4.6" height="4.6" rx="1"/></svg></span>`;

      const linkedCached = isLinked ? state.linkedFilesCache.get(linkId) : null;
      const linkedSubRel = isLinked ? (state.linkedSubRelById[linkId] || '') : '';
      const linkedBreadcrumbHtml = (isLinked && linkedSubRel)
        ? `<span class="linked-breadcrumb-bar"><button type="button" class="linked-back-btn" id="btnLinkedGoUp">${escapeHtml(t('goUp'))}</button><span class="linked-sub-path" title="${escapeHtml(linkedSubRel)}">/ ${escapeHtml(linkedSubRel)}</span></span>`
        : '';

      const cardsHtml = files.length
        ? files.map(f => {
            const fTag = f.tagId ? getTagById(f.tagId) : null;
            const dotColor = fTag ? fTag.color : '#686868';
            const isPlayable = f.category === 'audio' || f.category === 'video';
            const isApp = f.category === 'app';
            const isAppFolder = !!f.isAppFolder;
            const displayName = isApp ? f.name.replace(/\.(lnk|url|webloc|desktop|appref-ms)$/i, '') : f.name;
            const isSelected = state.selectedRelPaths.has(f.relPath) || state.selectedRelPath === f.relPath;
            const fallbackInner = isAppFolder
              ? `
                <div class="ios-folder-tile" data-folder-rel="${escapeHtml(f.relPath)}">
                  ${[0, 1, 2, 3].map(i => `<div class="ios-folder-mini-cell" data-mini-idx="${i}"></div>`).join('')}
                  <span class="ios-folder-count-badge">${(f.childItems || []).length}</span>
                </div>
              `
              : f.category === 'audio'
                ? `<div class="audio-disc-cover">${getCategorySvg('audio')}</div>`
                : `${getCategorySvg(f.category)}<span class="file-fallback-ext">${escapeHtml(f.ext)}</span>`;

            const toolsHtml = `
              <div class="card-hover-tools">
                ${(isApp || isAppFolder) ? '' : `
                <button type="button" class="card-tool-btn" data-ql-rel="${escapeHtml(f.relPath)}" title="快速预览 (空格)">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z"/>
                    <circle cx="8" cy="8" r="1.8"/>
                  </svg>
                </button>`}
                <button type="button" class="card-tool-btn" data-menu-rel="${escapeHtml(f.relPath)}" title="更多操作">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                    <circle cx="3.5" cy="8" r="1.2"/>
                    <circle cx="8" cy="8" r="1.2"/>
                    <circle cx="12.5" cy="8" r="1.2"/>
                  </svg>
                </button>
              </div>
            `;

            const cardHint = isAppFolder
              ? `${displayName}（${(f.childItems || []).length} 个应用）\n单击打开分组 · 拖入应用图标可添加进来 · 右键重命名或解散`
              : `${displayName}\n${isApp ? '双击启动应用 · 拖到另一个应用图标中间可合并分组' : '单击选中（按空格快速预览）· 双击打开'} · 拖动排序或换标签`;

            return `
              <div class="tag-node-card ${isApp ? 'kind-app' : ''} ${isAppFolder ? 'kind-app-folder' : ''} ${isSelected ? 'selected' : ''}" draggable="true" data-rel="${escapeHtml(f.relPath)}" title="${escapeHtml(cardHint)}">
                <div class="tag-node-thumb">
                  ${isLinked ? '' : `<button type="button" class="tag-node-corner-dot" data-dot-rel="${escapeHtml(f.relPath)}" style="background:${escapeHtml(dotColor)};" title="点击切换颜色标签"></button>`}
                  ${isListMode ? '' : toolsHtml}
                  ${isAppFolder ? '' : '<img class="card-thumb-img" alt="" />'}
                  <div class="file-fallback-icon">${fallbackInner}</div>
                  ${isPlayable ? `<button type="button" class="card-media-play-btn" data-play-rel="${escapeHtml(f.relPath)}" title="播放 / 暂停预览">${PLAY_SVG}</button>
                  <div class="card-eq-badge" aria-hidden="true"><span></span><span></span><span></span></div>
                  <div class="card-media-bar"><div class="card-media-track" title="点击跳转进度"><div class="card-media-fill"></div></div><span class="card-media-time">0:00</span></div>` : ''}
                  <span class="tag-node-kind-pill">${escapeHtml(isAppFolder ? '分组' : (isApp ? '应用' : (f.isDirectory ? '文件夹' : f.ext)))}</span>
                </div>
                <div class="tag-node-meta">
                  <div class="tag-node-name">${escapeHtml(displayName)}</div>
                  <div class="tag-node-sub">
                    <span class="list-ext-badge">${escapeHtml(isAppFolder ? '应用分组' : (isApp ? '应用' : (f.isDirectory ? '文件夹' : f.ext)))}</span>
                    <span>${isAppFolder ? `${(f.childItems || []).length} 项` : (isApp ? '快捷方式' : (f.isDirectory ? '文件夹' : formatBytes(f.size)))}</span>
                    <span>${formatDateShort(f.mtimeMs)}</span>
                  </div>
                </div>
                ${isListMode ? toolsHtml : ''}
              </div>
            `;
          }).join('')
        : `
          <div class="empty-state">
            <div class="empty-state-icon">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2.2h7A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-10Z"/>
              </svg>
            </div>
            <div class="empty-state-title">「${escapeHtml(titleText)}」里还没有文件</div>
            <div class="empty-state-sub">直接把桌面或文件夹中的文件拖到这里，或者点右上角「添文件」/ 左下角「一键整理桌面」即可收纳。</div>
          </div>
        `;

      const modeBadge = isLinked
        ? `${t('modeLinkedPrefix')} · ${linkedCached?.currentDir || linkedFolder.dirPath}`
        : (state.settings?.organizeBySubfolders ? t('modeSubfolders') : t('modeFlat'));
      const defaultFootHint = isLinked
        ? t('footHintLinked')
        : (isAppGrid ? t('footHintApp') : t('footHintNormal'));
      const emptyMsg = (isLinked && linkedCached?.missing)
        ? (linkedCached.error || '该本地目录暂不可访问（可能已移动或外接硬盘未连接）')
        : (isLinked ? '此本地文件夹为空，可直接把文件拖到这里放入该目录。' : '直接把桌面或文件夹中的文件拖到这里，或者点右上角「添文件」/ 左下角「一键整理桌面」即可收纳。');
      const finalCardsHtml = files.length ? cardsHtml : `
        <div class="empty-state">
          <div class="empty-state-icon">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2.2h7A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-10Z"/>
            </svg>
          </div>
          <div class="empty-state-title">「${escapeHtml(titleText)}」${(isLinked && linkedCached?.missing) ? '暂不可访问' : '里还没有文件'}</div>
          <div class="empty-state-sub">${escapeHtml(emptyMsg)}</div>
        </div>
      `;
      winEl.innerHTML = `
        <div class="tag-browser-head">
          <div class="tag-browser-title">
            ${dotBadgeHtml}
            <span class="tag-browser-title-text">${escapeHtml(titleText)}</span>
            <span class="tag-archive-count">${files.length} ${escapeHtml(t('countUnit'))}${totalSize > 0 ? ' · ' + formatBytes(totalSize) : ''}</span>
            ${linkedBreadcrumbHtml}
          </div>
          <div class="tag-browser-sortbar">
            ${viewBtnsHtml}
            ${sortBtnsHtml}
            ${isLinked ? `<button type="button" class="tag-sort-btn" id="btnBubbleOpenLinkedDir">${escapeHtml(t('openDir'))}</button>` : `<button type="button" class="tag-sort-btn" id="btnBubbleImport">${escapeHtml(t('addFilesShort'))}</button>`}
            <button type="button" class="tag-sort-btn" id="btnCloseTagBrowser" title="关闭预览">✕</button>
          </div>
        </div>
        <div class="tag-browser-body">
          <div class="tag-browser-grid view-${escapeHtml(viewMode)} ${isAppGrid ? 'is-app-grid' : ''} ${state.selectedRelPaths.size >= 2 ? 'has-multi-select' : ''}" id="tagBrowserGrid">${finalCardsHtml}</div>
        </div>
        <div class="tag-browser-foot">
          <span id="tagBrowserFootLeft" data-default-hint="${escapeHtml(defaultFootHint)}">${escapeHtml(defaultFootHint)}</span>
          <span style="max-width:38%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(modeBadge)}">${escapeHtml(modeBadge)}${tag ? ' · ' + tag.color.toUpperCase() : ''}</span>
        </div>
      `;
      syncCardSelectionUI(winEl);

      winEl.querySelector('#btnLinkedGoUp')?.addEventListener('click', () => {
        if (!isLinked || !linkId) return;
        const cur = state.linkedSubRelById[linkId] || '';
        const parts = cur.split('/').filter(Boolean);
        parts.pop();
        state.linkedSubRelById[linkId] = parts.join('/');
        clearSelection();
        openTagArchiveBrowser(viewId, true);
      });
      winEl.querySelector('#btnBubbleOpenLinkedDir')?.addEventListener('click', () => {
        const dirToOpen = linkedCached?.currentDir || linkedFolder?.dirPath;
        if (dirToOpen) api.openFile(dirToOpen);
      });

      // Marquee Box-Select on empty space inside .tag-browser-body (supports auto-scroll + Ctrl/Cmd additive)
      const bodyEl = winEl.querySelector('.tag-browser-body');
      if (bodyEl) {
        bodyEl.addEventListener('mousedown', ev => {
          if (ev.button !== 0) return;
          if (ev.target.closest('.tag-node-card, button, input, a, .ios-folder-backdrop')) return;
          // Ignore click on native scrollbar track
          if (ev.clientX > bodyEl.getBoundingClientRect().left + bodyEl.clientWidth) return;

          api.focusOverlay();
          const additive = !!(ev.ctrlKey || ev.metaKey);
          const baseSelection = additive ? new Set(state.selectedRelPaths) : new Set();
          const bRect0 = bodyEl.getBoundingClientRect();
          const startClientX = ev.clientX;
          const startClientY = ev.clientY;
          const startX = startClientX - bRect0.left + bodyEl.scrollLeft;
          const startY = startClientY - bRect0.top + bodyEl.scrollTop;

          let marqueeEl = null;
          let active = false;
          let lastClientX = startClientX;
          let lastClientY = startClientY;
          let autoScrollRaf = 0;

          const updateMarquee = () => {
            if (!active || !marqueeEl || !bodyEl.isConnected) return;
            const br = bodyEl.getBoundingClientRect();
            const curX = lastClientX - br.left + bodyEl.scrollLeft;
            const curY = lastClientY - br.top + bodyEl.scrollTop;
            const minX = Math.max(0, Math.min(startX, curX));
            const minY = Math.max(0, Math.min(startY, curY));
            const maxX = Math.min(bodyEl.scrollWidth, Math.max(startX, curX));
            const maxY = Math.min(bodyEl.scrollHeight, Math.max(startY, curY));

            marqueeEl.style.left = `${Math.round(minX)}px`;
            marqueeEl.style.top = `${Math.round(minY)}px`;
            marqueeEl.style.width = `${Math.max(1, Math.round(maxX - minX))}px`;
            marqueeEl.style.height = `${Math.max(1, Math.round(maxY - minY))}px`;

            const nextSel = new Set(baseSelection);
            const cards = bodyEl.querySelectorAll('.tag-node-card');
            for (const c of cards) {
              const cr = c.getBoundingClientRect();
              const cLeft = cr.left - br.left + bodyEl.scrollLeft;
              const cTop = cr.top - br.top + bodyEl.scrollTop;
              const cRight = cLeft + cr.width;
              const cBottom = cTop + cr.height;
              const hit = !(cRight < minX || cLeft > maxX || cBottom < minY || cTop > maxY);
              if (hit) {
                if (additive && baseSelection.has(c.dataset.rel)) nextSel.delete(c.dataset.rel);
                else nextSel.add(c.dataset.rel);
              }
            }
            setSelection(nextSel);
            syncCardSelectionUI(winEl);
          };

          const tickAutoScroll = () => {
            if (!active || !bodyEl.isConnected) return;
            const br = bodyEl.getBoundingClientRect();
            const edgePad = 34;
            let dy = 0;
            if (lastClientY < br.top + edgePad) dy = -Math.min(18, Math.ceil((br.top + edgePad - lastClientY) * 0.45));
            else if (lastClientY > br.bottom - edgePad) dy = Math.min(18, Math.ceil((lastClientY - (br.bottom - edgePad)) * 0.45));
            if (dy !== 0) {
              bodyEl.scrollTop += dy;
              updateMarquee();
            }
            autoScrollRaf = requestAnimationFrame(tickAutoScroll);
          };

          const onMove = me => {
            lastClientX = me.clientX;
            lastClientY = me.clientY;
            if (!active) {
              if (Math.hypot(lastClientX - startClientX, lastClientY - startClientY) < 5) return;
              active = true;
              bodyEl.classList.add('is-marquee-selecting');
              marqueeEl = document.createElement('div');
              marqueeEl.className = 'marquee-select-box';
              bodyEl.appendChild(marqueeEl);
              autoScrollRaf = requestAnimationFrame(tickAutoScroll);
            }
            updateMarquee();
          };

          const onUp = () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            if (autoScrollRaf) cancelAnimationFrame(autoScrollRaf);
            bodyEl.classList.remove('is-marquee-selecting');
            if (marqueeEl) marqueeEl.remove();
            if (!active && !additive) {
              clearSelection();
              syncCardSelectionUI(winEl);
            }
          };

          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        });
      }

      winEl.querySelector('#btnCloseTagBrowser')?.addEventListener('click', closeTagArchiveBrowser);
      winEl.querySelector('#btnBubbleImport')?.addEventListener('click', async () => {
        const res = await api.pickAndImportFiles(dropTagId);
        if (res && !res.canceled) {
          state.files = res.files;
          state.tags = res.tags;
          renderDrawer();
          openTagArchiveBrowser(viewId, true);
          if (res.added?.length) showToast(`已收纳 ${res.added.length} 个文件到「${titleText}」`);
        }
      });

      winEl.querySelectorAll('.view-mode-btn[data-view]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const nextView = btn.dataset.view;
          const viewKey = getViewModeKey();
          const curView = getViewModeFor(viewKey);
          if (!nextView || nextView === curView) return;
          const nextSettings = await api.updateSettings({ viewModes: { [viewKey]: nextView } });
          state.settings = nextSettings;
          renderInner();
        });
      });

      winEl.querySelectorAll('.tag-sort-btn[data-sort]').forEach(btn => {
        btn.addEventListener('click', () => {
          const k = btn.dataset.sort;
          if (state.sortBy === k) state.sortAsc = !state.sortAsc;
          else {
            state.sortBy = k;
            state.sortAsc = k === 'time' || k === 'size' ? false : true;
          }
          renderInner();
        });
      });

      // Wire up every file card
      const fileByRel = new Map(files.map(f => [f.relPath, f]));
      winEl.querySelectorAll('.tag-node-card').forEach(cardEl => {
        const rel = cardEl.dataset.rel;
        const file = fileByRel.get(rel);
        if (!file) return;

        // Async OS thumbnail OR iOS 2x2 app-folder mini icons
        if (file.isAppFolder) {
          const cells = cardEl.querySelectorAll('.ios-folder-mini-cell');
          const previewKids = (file.childItems || []).slice(0, 4);
          previewKids.forEach((kid, idx) => {
            const cell = cells[idx];
            if (!cell) return;
            api.getThumbnail(kid.fullPath, kid.mtimeMs, kid.category).then(url => {
              if (!cell.isConnected) return;
              if (url) {
                const im = document.createElement('img');
                im.src = url;
                im.onload = () => im.classList.add('loaded');
                cell.appendChild(im);
              } else {
                cell.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#a3a3a3" stroke-width="1.8"><rect x="4" y="4" width="16" height="16" rx="4"/></svg>`;
              }
            }).catch(() => {});
          });
        } else {
          enqueueThumb(file, cardEl);
        }

        // Track hovered card so Spacebar previews the card under cursor even before clicking!
        cardEl.addEventListener('mouseenter', () => { state.hoveredRelPath = rel; });
        cardEl.addEventListener('mouseleave', () => { if (state.hoveredRelPath === rel) state.hoveredRelPath = null; });

        // Single click: open iOS App Folder overlay OR select card (supports Ctrl/Cmd toggle & Shift range)
        cardEl.addEventListener('click', ev => {
          if (ev.target.closest('button, input, .card-media-bar')) return;
          if (file.isAppFolder && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) {
            openIosAppFolder(file, winEl, viewId);
            return;
          }
          if (ev.shiftKey && state.lastSelectedRelPath) {
            const ids = files.map(x => x.relPath);
            const a = ids.indexOf(state.lastSelectedRelPath);
            const b = ids.indexOf(rel);
            if (a >= 0 && b >= 0) {
              const [lo, hi] = a < b ? [a, b] : [b, a];
              const next = (ev.ctrlKey || ev.metaKey) ? new Set(state.selectedRelPaths) : new Set();
              for (let i = lo; i <= hi; i++) next.add(ids[i]);
              setSelection(next, rel);
              syncCardSelectionUI(winEl);
              api.focusOverlay();
              return;
            }
          }
          if (ev.ctrlKey || ev.metaKey) {
            const next = new Set(state.selectedRelPaths);
            if (next.has(rel)) next.delete(rel);
            else next.add(rel);
            setSelection(next, next.has(rel) ? rel : null);
            syncCardSelectionUI(winEl);
            api.focusOverlay();
            return;
          }
          setSelection([rel], rel);
          syncCardSelectionUI(winEl);
          api.focusOverlay();
        });

        // Inline Play/Pause preview button (Audio & Video)
        cardEl.querySelector('[data-play-rel]')?.addEventListener('click', ev => {
          ev.stopPropagation();
          toggleCardMediaPlayback(file, cardEl);
        });

        // Quick Look eye button
        cardEl.querySelector('[data-ql-rel]')?.addEventListener('click', ev => {
          ev.stopPropagation();
          openQuickLook(file, files);
        });

        // Color dot picker
        cardEl.querySelector('[data-dot-rel]')?.addEventListener('click', ev => {
          ev.stopPropagation();
          openTagColorPicker(file, ev.currentTarget);
        });

        // Dedicated '↗' drag-out button: ghosts the overlay out of the way so you can even drop onto a window sitting directly BEHIND the bubble!
        const dragOutBtn = cardEl.querySelector('[data-dragout-rel]');
        if (dragOutBtn) {
          dragOutBtn.addEventListener('click', ev => ev.stopPropagation());
          dragOutBtn.addEventListener('dragstart', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            state.dragCardRelPath = null;
            api.startDrag(file.fullPath, { hideWhileDragging: true });
          });
        }

        // More button -> context menu
        cardEl.querySelector('[data-menu-rel]')?.addEventListener('click', ev => {
          ev.stopPropagation();
          const r = ev.currentTarget.getBoundingClientRect();
          openFileContextMenu(file, r.left, r.bottom + 6);
        });

        // Double click -> Open file with default OS app (or open iOS App Folder / drill into subfolder in mapped folder)
        cardEl.addEventListener('dblclick', async ev => {
          if (ev.target.closest('button, input')) return;
          if (file.isAppFolder) {
            openIosAppFolder(file, winEl, viewId);
            return;
          }
          if (isLinked && file.isDirectory && linkId) {
            state.linkedSubRelById[linkId] = file.relPath;
            clearSelection();
            openTagArchiveBrowser(viewId, true);
            return;
          }
          const res = await api.openFile(file.fullPath);
          if (!res?.ok) showToast(res?.error || '无法打开文件');
        });

        // Right click -> Context menu (if right-clicking inside multi-selection, show batch menu!)
        cardEl.addEventListener('contextmenu', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          if (state.selectedRelPaths.has(rel) && state.selectedRelPaths.size > 1) {
            openBatchContextMenu(getSelectedFiles(), ev.clientX, ev.clientY);
          } else {
            setSelection([rel], rel);
            syncCardSelectionUI(winEl);
            openFileContextMenu(file, ev.clientX, ev.clientY);
          }
        });

        // Direct card drag: supports dragging a single card OR ALL box-selected cards together!
        // Uses native OS multi-file drag (CF_HDROP / macOS Finder) so dropping into WeChat / Desktop sends ALL real files,
        // while dropping inside the app moves the whole selected group in order or across tags!
        cardEl.addEventListener('dragstart', ev => {
          if (ev.target.closest('.drag-out-handle')) return;
          ev.preventDefault();
          let dragFiles;
          if (state.selectedRelPaths.has(rel) && state.selectedRelPaths.size > 1) {
            dragFiles = files.filter(x => state.selectedRelPaths.has(x.relPath));
          } else {
            setSelection([rel], rel);
            syncCardSelectionUI(winEl);
            dragFiles = [file];
          }
          state.dragCardRelPath = rel;
          state.dragCardRelPaths = dragFiles.map(x => x.relPath);
          state.dragCardFullPaths = dragFiles.map(x => x.fullPath);
          state.dragCardFromLinkId = isLinked ? linkId : null;
          const dragSet = new Set(state.dragCardRelPaths);
          winEl.querySelectorAll('.tag-node-card').forEach(c => {
            if (dragSet.has(c.dataset.rel)) c.classList.add('dragging');
          });
          api.startDrag(dragFiles.map(x => x.fullPath), { hideWhileDragging: false });
        });
        cardEl.addEventListener('dragend', () => {
          state.dragCardRelPath = null;
          state.dragCardRelPaths = [];
          state.dragCardFullPaths = [];
          state.dragCardFromLinkId = null;
          winEl.querySelectorAll('.tag-node-card').forEach(c => c.classList.remove('dragging', 'drag-over', 'drag-insert-left', 'drag-insert-right', 'drag-merge-target'));
          document.querySelectorAll('.tag-archive-row').forEach(r => r.classList.remove('drop-target'));
        });
        cardEl.addEventListener('dragover', ev => {
          const dragList = state.dragCardRelPaths.length ? state.dragCardRelPaths : (state.dragCardRelPath ? [state.dragCardRelPath] : []);
          if (!dragList.length || dragList.includes(rel) || !tag) return;
          ev.preventDefault();
          const srcFiles = dragList.map(r => fileByRel.get(r)).filter(Boolean);
          const allMergeableApps = srcFiles.length > 0 && srcFiles.every(sf => !sf.isAppFolder && sf.category === 'app');
          const canMerge = allMergeableApps && (file.isAppFolder || file.category === 'app');
          cardEl.classList.remove('drag-over', 'drag-insert-left', 'drag-insert-right', 'drag-merge-target');

          if (canMerge) {
            if (file.isAppFolder) {
              cardEl.classList.add('drag-merge-target');
              cardEl.dataset.dropZone = 'merge';
            } else {
              const r = cardEl.getBoundingClientRect();
              const ratio = (ev.clientX - r.left) / Math.max(1, r.width);
              if (ratio >= 0.25 && ratio <= 0.75) {
                cardEl.classList.add('drag-merge-target');
                cardEl.dataset.dropZone = 'merge';
              } else if (ratio < 0.25) {
                cardEl.classList.add('drag-insert-left');
                cardEl.dataset.dropZone = 'before';
              } else {
                cardEl.classList.add('drag-insert-right');
                cardEl.dataset.dropZone = 'after';
              }
            }
          } else {
            cardEl.classList.add('drag-over');
            cardEl.dataset.dropZone = 'reorder';
          }
        });
        cardEl.addEventListener('dragleave', () => {
          cardEl.classList.remove('drag-over', 'drag-insert-left', 'drag-insert-right', 'drag-merge-target');
          delete cardEl.dataset.dropZone;
        });
        cardEl.addEventListener('drop', async ev => {
          const dragList = state.dragCardRelPaths.length ? state.dragCardRelPaths.slice() : (state.dragCardRelPath ? [state.dragCardRelPath] : []);
          if (!dragList.length || dragList.includes(rel) || !tag) return;
          ev.preventDefault();
          ev.stopPropagation();
          const zone = cardEl.dataset.dropZone || 'reorder';
          cardEl.classList.remove('drag-over', 'drag-insert-left', 'drag-insert-right', 'drag-merge-target');
          delete cardEl.dataset.dropZone;

          state.dragCardRelPath = null;
          state.dragCardRelPaths = [];

          // iOS-style merge one or multiple selected apps into a folder!
          if (zone === 'merge') {
            const res = dragList.length > 1
              ? await api.mergeAppsIntoFolderBatch(dragList, rel, '应用合集')
              : await api.mergeAppsIntoFolder(dragList[0], rel, '应用合集');
            if (res?.ok) {
              state.files = res.files;
              state.tags = res.tags;
              clearSelection();
              renderDrawer();
              openTagArchiveBrowser(viewId, true);
              showToast(`已将 ${dragList.length} 个应用合并到「${res.folderName}」`);
            } else {
              showToast(res?.error || '合并分组失败');
            }
            return;
          }

          // Move ALL selected cards together as a contiguous block to target position!
          const curIds = files.map(x => x.relPath);
          const dragSet = new Set(dragList);
          const movingBlock = curIds.filter(id => dragSet.has(id));
          if (!movingBlock.length) return;
          const remaining = curIds.filter(id => !dragSet.has(id));
          let toIdx = remaining.indexOf(rel);
          if (toIdx < 0) return;
          if (zone === 'after') toIdx += 1;
          remaining.splice(toIdx, 0, ...movingBlock);
          tag.order = remaining;
          state.sortBy = 'custom';
          await api.saveTagOrder(tag.id, remaining);
          renderInner();
        });
      });

      scheduleSyncHitRects();
    };

    renderInner();

    // If viewing a mapped local folder, fetch latest live directory listing from disk!
    if (isLinked && linkId) {
      const seq = ++state.linkedFetchSeq;
      const subRel = state.linkedSubRelById[linkId] || '';
      api.listLinkedFolderFiles(linkId, subRel).then(res => {
        if (seq !== state.linkedFetchSeq || state.activeTagId !== viewId) return;
        state.linkedFilesCache.set(linkId, {
          subRel: res?.subRel || subRel,
          currentDir: res?.currentDir || linkedFolder.dirPath,
          files: res?.files || [],
          missing: !!res?.missing,
          error: res?.error || '',
        });
        renderInner();
      }).catch(() => {});
    }
  }

  // ============================================================================
  // iOS-Style Expanded App Folder Overlay inside the Bubble
  // ============================================================================
  function openIosAppFolder(folderFile, winEl, parentViewId) {
    winEl.querySelector('.ios-folder-backdrop')?.remove();
    const backdrop = document.createElement('div');
    backdrop.className = 'ios-folder-backdrop';

    const closeFolder = () => {
      backdrop.remove();
      scheduleSyncHitRects();
    };
    backdrop.addEventListener('mousedown', ev => {
      if (ev.target === backdrop) closeFolder();
    });

    const kids = folderFile.childItems || [];
    const cardsHtml = kids.length
      ? kids.map(k => {
          const disp = k.category === 'app' ? k.name.replace(/\.(lnk|url|webloc|desktop|appref-ms)$/i, '') : k.name;
          return `
            <div class="ios-folder-app-item" data-kid-rel="${escapeHtml(k.relPath)}" title="${escapeHtml(disp)}&#10;双击启动">
              <button type="button" class="ios-folder-eject-btn" data-eject-rel="${escapeHtml(k.relPath)}" title="移出此分组">移出</button>
              <div class="ios-folder-app-icon" data-kid-icon="${escapeHtml(k.relPath)}"></div>
              <div class="ios-folder-app-name">${escapeHtml(disp)}</div>
            </div>
          `;
        }).join('')
      : '<div style="grid-column:1/-1;text-align:center;color:#888;padding:30px 10px;font-size:12px;">分组为空</div>';

    backdrop.innerHTML = `
      <div class="ios-folder-win">
        <div class="ios-folder-head">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <button type="button" id="btnIosFolderTitle" class="ios-folder-title-btn" title="点击重命名分组">${escapeHtml(folderFile.name)}</button>
            <span class="tag-archive-count">${kids.length} 个应用</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <button type="button" id="btnIosUngroup" class="btn-soft" style="height:25px;padding:0 9px;font-size:11px;">解散分组</button>
            <button type="button" id="btnIosClose" class="icon-btn" title="关闭">✕</button>
          </div>
        </div>
        <div class="ios-folder-body">${cardsHtml}</div>
      </div>
    `;

    winEl.appendChild(backdrop);

    backdrop.querySelector('#btnIosClose')?.addEventListener('click', closeFolder);
    backdrop.querySelector('#btnIosUngroup')?.addEventListener('click', async () => {
      const res = await api.ungroupAppFolder(folderFile.relPath);
      if (res?.ok) {
        state.files = res.files;
        state.tags = res.tags;
        closeFolder();
        renderDrawer();
        openTagArchiveBrowser(parentViewId, true);
        showToast('已解散分组，应用已放回列表');
      }
    });

    // Click title to inline rename the real folder on disk
    backdrop.querySelector('#btnIosFolderTitle')?.addEventListener('click', ev => {
      const btn = ev.currentTarget;
      state.inlineEditing = true;
      api.focusOverlay();
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.value = folderFile.name;
      inp.className = 'tag-inline-input';
      inp.style.width = '180px';
      btn.replaceWith(inp);
      inp.focus();
      inp.select();
      let done = false;
      const commit = async cancel => {
        if (done) return;
        done = true;
        state.inlineEditing = false;
        const next = cancel ? folderFile.name : (inp.value.trim() || folderFile.name);
        btn.textContent = next;
        if (inp.isConnected) inp.replaceWith(btn);
        if (!cancel && next !== folderFile.name) {
          const res = await api.renameFile(folderFile.relPath, next);
          if (res?.ok) {
            state.files = res.files;
            folderFile.name = next;
            folderFile.relPath = res.relPath;
            renderDrawer();
            showToast(`分组已重命名为「${next}」`);
          }
        }
      };
      inp.addEventListener('blur', () => commit(false));
      inp.addEventListener('keydown', ke => {
        if (ke.key === 'Enter') { ke.preventDefault(); commit(false); }
        if (ke.key === 'Escape') { ke.preventDefault(); commit(true); }
      });
    });

    // Load crisp icons + wire double-click launch & eject button
    const kidByRel = new Map(kids.map(k => [k.relPath, k]));
    backdrop.querySelectorAll('.ios-folder-app-item').forEach(itemEl => {
      const kRel = itemEl.dataset.kidRel;
      const kid = kidByRel.get(kRel);
      if (!kid) return;

      const iconWrap = itemEl.querySelector('[data-kid-icon]');
      api.getThumbnail(kid.fullPath, kid.mtimeMs, kid.category).then(url => {
        if (!iconWrap || !iconWrap.isConnected) return;
        if (url) {
          iconWrap.innerHTML = `<img src="${escapeHtml(url)}" alt="" />`;
        } else {
          iconWrap.innerHTML = getCategorySvg(kid.category);
        }
      }).catch(() => {});

      itemEl.addEventListener('dblclick', async ev => {
        if (ev.target.closest('button')) return;
        const res = await api.openFile(kid.fullPath);
        if (!res?.ok) showToast(res?.error || '无法启动应用');
      });

      itemEl.querySelector('[data-eject-rel]')?.addEventListener('click', async ev => {
        ev.stopPropagation();
        const res = await api.removeItemFromAppFolder(kRel);
        if (res?.ok) {
          state.files = res.files;
          state.tags = res.tags;
          renderDrawer();
          openTagArchiveBrowser(parentViewId, true);
          if (!res.folderRemoved) {
            const refreshedFolder = state.files.find(x => x.relPath === folderFile.relPath);
            const newWin = document.querySelector('#tagArchiveBrowser .tag-browser-win');
            if (refreshedFolder && newWin) openIosAppFolder(refreshedFolder, newWin, parentViewId);
          }
          showToast('已移出分组');
        }
      });
    });

    scheduleSyncHitRects();
  }

  // ============================================================================
  // Tag Color Picker & Monochrome Fanned Swatch-Card Manager
  // (Exact CodeMotion interaction: protects defaults, manages custom colors)
  // ============================================================================
  function openTagColorPicker(fileOrNull, anchorEl) {
    document.getElementById('nodeTagPickerPop')?.remove();
    document.getElementById('ctxMenu')?.remove();

    const pop = document.createElement('div');
    pop.id = 'nodeTagPickerPop';
    pop.className = 'node-tag-picker-pop';
    pop.addEventListener('mousedown', ev => ev.stopPropagation());

    let manageMode = !fileOrNull; // If opened from sidebar swatch icon, jump straight to add/manage!

    const close = () => {
      pop.remove();
      document.removeEventListener('mousedown', onDoc, true);
      scheduleSyncHitRects();
    };
    const onDoc = ev => {
      if (!pop.contains(ev.target)) close();
    };
    setTimeout(() => document.addEventListener('mousedown', onDoc, true), 0);

    const renderPop = () => {
      if (manageMode) {
        const customTags = state.tags.filter(t => !t.isDefault);
        const defaultTags = state.tags.filter(t => t.isDefault);

        const customHtml = customTags.length
          ? customTags.map(t => `
              <div class="ntp-mgr-row">
                <span class="ntp-mgr-left">
                  <span class="ntp-swatch" style="background:${escapeHtml(t.color)};"></span>
                  <span class="ntp-mgr-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
                </span>
                <button type="button" class="ntp-del-btn" data-del-tid="${escapeHtml(t.id)}" title="删除此自定义颜色">删除</button>
              </div>
            `).join('')
          : '<div class="ntp-mgr-empty">暂无自定义颜色标签</div>';

        const defHtml = defaultTags.map(t => `
          <div class="ntp-mgr-row is-default">
            <span class="ntp-mgr-left">
              <span class="ntp-swatch" style="background:${escapeHtml(t.color)};"></span>
              <span class="ntp-mgr-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
            </span>
            <span class="ntp-def-badge">默认</span>
          </div>
        `).join('');

        pop.innerHTML = `
          <div class="ntp-head">
            <span>管理标签颜色</span>
            ${fileOrNull ? '<button type="button" id="ntpBackToPick" class="ntp-back-btn">← 返回</button>' : '<button type="button" id="ntpClosePop" class="ntp-back-btn">✕</button>'}
          </div>
          <div class="ntp-custom-bar">
            <label class="ntp-custom-label">
              <input id="ntpNewColor" type="color" value="#38bdf8" style="width:20px;height:20px;border:none;background:none;padding:0;cursor:pointer;"/>
              <span>新增自定义颜色</span>
            </label>
            <button type="button" id="ntpCreateColor" class="btn-pill" style="height:24px;padding:0 10px;">添加</button>
          </div>
          <div class="ntp-sep"></div>
          <div class="ntp-mgr-list">
            ${customHtml}
            <div class="ntp-sep"></div>
            ${defHtml}
          </div>
        `;

        pop.querySelector('#ntpBackToPick')?.addEventListener('click', ev => {
          ev.stopPropagation();
          manageMode = false;
          renderPop();
        });
        pop.querySelector('#ntpClosePop')?.addEventListener('click', close);

        pop.querySelector('#ntpCreateColor')?.addEventListener('click', async () => {
          const col = (pop.querySelector('#ntpNewColor')?.value || '#38bdf8').toLowerCase();
          const res = await api.addCustomTag(col, '');
          if (res?.ok) {
            state.tags = res.tags;
            renderDrawer();
            renderPop();
            showToast('已新增颜色标签（在左侧双击可改名）');
          }
        });

        pop.querySelectorAll('[data-del-tid]').forEach(btn => {
          btn.addEventListener('click', async ev => {
            ev.stopPropagation();
            const delId = btn.dataset.delTid;
            const res = await api.deleteCustomTag(delId);
            if (res?.ok) {
              state.tags = res.tags;
              state.files = res.files;
              if (state.activeTagId === delId) closeTagArchiveBrowser();
              renderDrawer();
              renderPop();
              showToast('已删除自定义颜色标签');
            }
          });
        });

        scheduleSyncHitRects();
        return;
      }

      const targetFiles = Array.isArray(fileOrNull) ? fileOrNull.filter(Boolean) : (fileOrNull ? [fileOrNull] : []);
      const isBatch = targetFiles.length > 1;
      const firstFile = targetFiles[0] || null;
      const curTag = !isBatch && firstFile?.tagId ? getTagById(firstFile.tagId) : null;

      // Color dot grid picker for one or multiple selected files
      const swatchesHtml = state.tags.map(t => `
        <button type="button" class="ntp-dot-btn ${curTag?.id === t.id ? 'active' : ''}" data-tid="${escapeHtml(t.id)}" title="${escapeHtml(t.name)} (${t.color})">
          <span class="ntp-dot-circle" style="background:${escapeHtml(t.color)};"></span>
        </button>
      `).join('');

      pop.innerHTML = `
        <div class="ntp-head"><span>${isBatch ? `批量移至标签（已选 ${targetFiles.length} 项）` : '标记颜色分类'}</span></div>
        <div class="ntp-dot-grid">${swatchesHtml}</div>
        <div class="ntp-sep"></div>
        <div class="ntp-custom-bar">
          <label class="ntp-custom-label">
            <input id="ntpCustomColor" type="color" value="${curTag?.color || '#38bdf8'}" style="width:20px;height:20px;border:none;background:none;padding:0;cursor:pointer;"/>
            <span>自定义标签颜色</span>
          </label>
          <div class="ntp-custom-actions">
            <button type="button" id="ntpManageSwatches" class="ntp-swatch-mgr-btn" title="管理 / 删除自定义颜色（默认颜色不可删除）">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2.2" y="2.6" width="5" height="10.8" rx="1.2"/>
                <path d="M7.2 4.3 10.3 3.4a1.05 1.05 0 0 1 1.3.72l2 7.3a1.05 1.05 0 0 1-.72 1.3l-2.7.75"/>
                <path d="M7.2 13.4h5.1a1.05 1.05 0 0 0 1.05-1.05v-.85"/>
                <circle cx="4.7" cy="11.1" r="0.65" fill="currentColor" stroke="none"/>
              </svg>
            </button>
            <button type="button" id="ntpAddCustom" class="btn-pill" style="height:24px;padding:0 9px;">确定</button>
          </div>
        </div>
        <button type="button" class="ntp-row" data-act="clear" style="color:#9a9a9a;">
          <span class="ntp-swatch" style="background:#6e6e6e;"></span>
          <span>${isBatch ? `清除 ${targetFiles.length} 项标记（归入未归类）` : '清除标记（归入未归类）'}</span>
        </button>
      `;

      const assignTargets = async tid => {
        if (!targetFiles.length) return;
        const rels = targetFiles.map(f => f.relPath);
        const res = rels.length > 1
          ? await api.assignFilesTag(rels, tid)
          : await api.assignFileTag(rels[0], tid);
        if (res?.ok) {
          state.files = res.files;
          state.tags = res.tags;
          if (rels.length > 1) clearSelection();
          renderDrawer();
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
          if (rels.length > 1) {
            const tObj = tid ? getTagById(tid) : null;
            showToast(tObj ? `已将 ${res.movedCount || rels.length} 个文件移至「${tObj.name}」` : `已清除 ${res.movedCount || rels.length} 个文件的标签`);
          }
        }
      };

      pop.querySelectorAll('[data-tid]').forEach(btn => {
        btn.addEventListener('click', async () => {
          await assignTargets(btn.dataset.tid);
          close();
        });
      });

      pop.querySelector('[data-act="clear"]')?.addEventListener('click', async () => {
        await assignTargets(null);
        close();
      });

      pop.querySelector('#ntpManageSwatches')?.addEventListener('click', ev => {
        ev.stopPropagation();
        manageMode = true;
        renderPop();
      });

      pop.querySelector('#ntpAddCustom')?.addEventListener('click', async () => {
        const color = (pop.querySelector('#ntpCustomColor')?.value || '#38bdf8').toLowerCase();
        const addRes = await api.addCustomTag(color, '');
        if (addRes?.ok && addRes.tag) {
          state.tags = addRes.tags;
          await assignTargets(addRes.tag.id);
          showToast('已应用自定义颜色并同步到左侧标签列表');
        }
        close();
      });

      scheduleSyncHitRects();
    };

    renderPop();
    document.body.appendChild(pop);

    const r = anchorEl.getBoundingClientRect();
    const left = Math.max(10, Math.min(window.innerWidth - 256, r.left));
    const top = Math.max(10, Math.min(window.innerHeight - 280, r.bottom + 6));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    scheduleSyncHitRects();
  }

  // ============================================================================
  // File Card Context Menu + Inline File Rename
  // ============================================================================
  function openLinkedFolderContextMenu(lf, x, y, onRenameAlias) {
    document.getElementById('ctxMenu')?.remove();
    document.getElementById('nodeTagPickerPop')?.remove();

    const menu = document.createElement('div');
    menu.id = 'ctxMenu';
    menu.className = 'ctx-menu';
    menu.addEventListener('mousedown', ev => ev.stopPropagation());

    const openLabel = '在资源管理器中打开';
    menu.innerHTML = `
      <div style="padding:5px 10px 4px;font-size:11px;color:#8c8c8c;border-bottom:1px solid rgba(255,255,255,0.07);margin-bottom:3px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(lf.dirPath)}">${escapeHtml(lf.dirPath)}</div>
      <button type="button" class="ctx-item" data-act="openDir"><span>${openLabel}</span></button>
      <button type="button" class="ctx-item" data-act="renameAlias"><span>重命名显示别名</span></button>
      <button type="button" class="ctx-item" data-act="copyDirPath"><span>复制目录路径</span></button>
      <div class="ctx-sep"></div>
      <button type="button" class="ctx-item danger" data-act="unmap"><span>取消映射（不删原文件）</span></button>
    `;

    const close = () => {
      menu.remove();
      document.removeEventListener('mousedown', onDoc, true);
      scheduleSyncHitRects();
    };
    const onDoc = ev => {
      if (!menu.contains(ev.target)) close();
    };
    setTimeout(() => document.addEventListener('mousedown', onDoc, true), 0);

    menu.addEventListener('click', async ev => {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      close();
      if (act === 'openDir') {
        await api.openFile(lf.dirPath);
      } else if (act === 'renameAlias') {
        if (typeof onRenameAlias === 'function') onRenameAlias();
      } else if (act === 'copyDirPath') {
        await api.copyPath(lf.dirPath);
        showToast('已复制本地目录路径');
      } else if (act === 'unmap') {
        const res = await api.removeLinkedFolder(lf.id);
        if (res?.ok) {
          state.linkedFolders = res.linkedFolders || [];
          state.linkedFilesCache.delete(lf.id);
          if (state.activeTagId === `__link__:${lf.id}`) closeTagArchiveBrowser();
          renderDrawer();
          showToast(`已取消映射「${lf.name}」（本地原文件完好无损）`);
        }
      }
    });

    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 210;
    const mh = menu.offsetHeight || 160;
    menu.style.left = `${Math.max(10, Math.min(window.innerWidth - mw - 10, x))}px`;
    menu.style.top = `${Math.max(10, Math.min(window.innerHeight - mh - 10, y))}px`;
    scheduleSyncHitRects();
  }

  function openBatchContextMenu(selectedFiles, x, y) {
    if (!Array.isArray(selectedFiles) || selectedFiles.length < 2) return;
    document.getElementById('ctxMenu')?.remove();
    document.getElementById('nodeTagPickerPop')?.remove();

    const menu = document.createElement('div');
    menu.id = 'ctxMenu';
    menu.className = 'ctx-menu';
    menu.addEventListener('mousedown', ev => ev.stopPropagation());

    const trashLabel = '全部移到回收站';
    const restorable = selectedFiles.filter(f => f.originPath);

    menu.innerHTML = `
      <div style="padding:5px 10px 4px;font-size:11px;color:#8c8c8c;border-bottom:1px solid rgba(255,255,255,0.07);margin-bottom:3px;">已选中 ${selectedFiles.length} 个文件</div>
      <button type="button" class="ctx-item" data-act="batchTag"><span>批量移动到标签…</span></button>
      ${restorable.length ? `<button type="button" class="ctx-item" data-act="batchRestore"><span>批量还原回原位置（${restorable.length} 项）</span></button>` : ''}
      <button type="button" class="ctx-item" data-act="batchClearSel"><span>取消多选</span></button>
      <div class="ctx-sep"></div>
      <button type="button" class="ctx-item danger" data-act="batchTrash"><span>${trashLabel}</span></button>
    `;

    const close = () => {
      menu.remove();
      document.removeEventListener('mousedown', onDoc, true);
      scheduleSyncHitRects();
    };
    const onDoc = ev => {
      if (!menu.contains(ev.target)) close();
    };
    setTimeout(() => document.addEventListener('mousedown', onDoc, true), 0);

    menu.addEventListener('click', async ev => {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      const anchorRect = menu.getBoundingClientRect();
      close();

      if (act === 'batchTag') {
        openTagColorPicker(selectedFiles, { getBoundingClientRect: () => anchorRect });
      } else if (act === 'batchRestore') {
        const res = await api.restoreFilesToOriginBatch(restorable.map(f => f.relPath));
        if (res?.files) {
          state.files = res.files;
          state.tags = res.tags || state.tags;
          clearSelection();
          renderDrawer();
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
        }
        if (res?.ok) {
          showToast(`已将 ${res.restoredCount} 个文件还原回原位置`);
        } else if (res?.restoredCount > 0 && res?.errors?.length) {
          showToast(`已还原 ${res.restoredCount} 项，另有 ${res.errors.length} 项未完成：${res.errors[0]?.error || '请核对源与目标目录'}`);
        } else {
          showToast(res?.errors?.[0]?.error || '批量还原失败');
        }
      } else if (act === 'batchClearSel') {
        clearSelection();
        const winEl = document.querySelector('#tagArchiveBrowser .tag-browser-win');
        syncCardSelectionUI(winEl);
      } else if (act === 'batchTrash') {
        const res = await api.trashFilesBatch(selectedFiles.map(f => f.fullPath));
        if (res?.ok) {
          state.files = res.files;
          state.tags = res.tags || state.tags;
          clearSelection();
          renderDrawer();
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
          showToast(`已将 ${res.trashedCount} 个文件移到回收站`);
        } else {
          showToast('批量删除失败');
        }
      }
    });

    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 196;
    const mh = menu.offsetHeight || 180;
    menu.style.left = `${Math.max(10, Math.min(window.innerWidth - mw - 10, x))}px`;
    menu.style.top = `${Math.max(10, Math.min(window.innerHeight - mh - 10, y))}px`;
    scheduleSyncHitRects();
  }

  function openFileContextMenu(file, x, y) {
    document.getElementById('ctxMenu')?.remove();
    document.getElementById('nodeTagPickerPop')?.remove();

    const menu = document.createElement('div');
    menu.id = 'ctxMenu';
    menu.className = 'ctx-menu';
    menu.addEventListener('mousedown', ev => ev.stopPropagation());

    const revealLabel = '在资源管理器中显示';
    const trashLabel = '移到回收站';

    menu.innerHTML = `
      ${file.isAppFolder ? '<button type="button" class="ctx-item" data-act="ungroup"><span>解散应用分组</span></button>' : (file.category === 'app' ? '' : '<button type="button" class="ctx-item" data-act="quicklook"><span>快速预览（空格）</span></button>')}
      <button type="button" class="ctx-item" data-act="open"><span>打开${file.isDirectory ? '文件夹' : '文件'}</span></button>
      <button type="button" class="ctx-item" data-act="reveal"><span>${revealLabel}</span></button>
      ${file.linkId ? '' : '<button type="button" class="ctx-item" data-act="tag"><span>更改颜色标签…</span></button>'}
      <button type="button" class="ctx-item" data-act="rename"><span>重命名</span></button>
      <button type="button" class="ctx-item" data-act="copyPath"><span>复制文件路径</span></button>
      ${file.originPath ? '<div class="ctx-sep"></div><button type="button" class="ctx-item" data-act="restore"><span>还原回原位置</span></button>' : ''}
      <div class="ctx-sep"></div>
      <button type="button" class="ctx-item danger" data-act="trash"><span>${trashLabel}</span></button>
    `;

    const close = () => {
      menu.remove();
      document.removeEventListener('mousedown', onDoc, true);
      scheduleSyncHitRects();
    };
    const onDoc = ev => {
      if (!menu.contains(ev.target)) close();
    };
    setTimeout(() => document.addEventListener('mousedown', onDoc, true), 0);

    menu.addEventListener('click', async ev => {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      const anchorRect = menu.getBoundingClientRect();
      close();

      if (act === 'ungroup') {
        const res = await api.ungroupAppFolder(file.relPath);
        if (res?.ok) {
          state.files = res.files;
          state.tags = res.tags;
          renderDrawer();
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
          showToast('已解散应用分组');
        }
      } else if (act === 'quicklook') {
        openQuickLook(file, state.visibleFiles);
      } else if (act === 'open') {
        const res = await api.openFile(file.fullPath);
        if (!res?.ok) showToast(res?.error || '无法打开');
      } else if (act === 'reveal') {
        await api.revealFile(file.fullPath);
      } else if (act === 'tag') {
        const cardDot = document.querySelector(`[data-dot-rel="${CSS.escape(file.relPath)}"]`);
        openTagColorPicker(file, cardDot || { getBoundingClientRect: () => anchorRect });
      } else if (act === 'rename') {
        startFileInlineRename(file);
      } else if (act === 'copyPath') {
        await api.copyPath(file.fullPath);
        showToast('已复制文件路径');
      } else if (act === 'restore') {
        const res = await api.restoreFileToOrigin(file.relPath);
        if (res?.files) {
          state.files = res.files;
          renderDrawer();
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
        }
        if (res?.ok) {
          showToast(res.usedDesktopFallback ? t('mvRestoreFallbackDesktop') : t('mvRestoreDone'));
        } else if (res?.partial || res?.stagingDir) {
          await refreshPendingMoveRecoveries();
          showToast(t('mvRestorePartialToast'));
        } else {
          showToast(res?.error || '还原失败');
        }
      } else if (act === 'trash') {
        const res = await api.trashFile(file.fullPath);
        if (res?.ok) {
          state.files = res.files;
          renderDrawer();
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
          showToast(`已${trashLabel}`);
        } else {
          showToast(res?.error || '删除失败');
        }
      }
    });

    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 184;
    const mh = menu.offsetHeight || 220;
    menu.style.left = `${Math.max(10, Math.min(window.innerWidth - mw - 10, x))}px`;
    menu.style.top = `${Math.max(10, Math.min(window.innerHeight - mh - 10, y))}px`;
    scheduleSyncHitRects();
  }

  function startFileInlineRename(file) {
    const card = document.querySelector(`.tag-node-card[data-rel="${CSS.escape(file.relPath)}"]`);
    const nameEl = card?.querySelector('.tag-node-name');
    if (!nameEl) return;

    state.inlineEditing = true;
    api.focusOverlay();
    scheduleSyncHitRects();

    const inp = document.createElement('input');
    inp.type = 'text';
    inp.value = file.name;
    inp.className = 'tag-inline-input';
    inp.style.width = '100%';
    nameEl.replaceWith(inp);
    inp.focus({ preventScroll: true });
    // Select filename stem without extension
    const dotIdx = !file.isDirectory ? file.name.lastIndexOf('.') : -1;
    inp.setSelectionRange(0, dotIdx > 0 ? dotIdx : file.name.length);

    let done = false;
    const commit = async cancel => {
      if (done) return;
      done = true;
      state.inlineEditing = false;
      const next = cancel ? file.name : (inp.value.trim() || file.name);
      if (inp.isConnected) {
        nameEl.textContent = next;
        inp.replaceWith(nameEl);
      }
      if (!cancel && next !== file.name) {
        const res = file.linkId
          ? await api.renameLinkedFile(file.linkId, file.relPath, next)
          : await api.renameFile(file.relPath, next);
        if (res?.ok) {
          if (res.files) state.files = res.files;
          if (res.linkedFolders) state.linkedFolders = res.linkedFolders;
          renderDrawer();
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
          showToast(`已重命名为「${next}」`);
        } else {
          showToast(res?.error || '重命名失败');
        }
      }
      scheduleSyncHitRects();
    };

    inp.addEventListener('mousedown', e => e.stopPropagation());
    inp.addEventListener('click', e => e.stopPropagation());
    inp.addEventListener('blur', () => commit(false));
    inp.addEventListener('keydown', ke => {
      if (ke.key === 'Enter') { ke.preventDefault(); commit(false); }
      if (ke.key === 'Escape') { ke.preventDefault(); commit(true); }
    });
  }

  // ============================================================================
  // Settings Modal
  // ============================================================================
  function openSettingsModal() {
    closeTagArchiveBrowser();
    state.modalOpen = 'settings';
    populateSettingsUI();
    settingsModal.style.display = 'flex';
    api.focusOverlay();
    scheduleSyncHitRects();
  }

  function closeSettingsModal() {
    settingsModal.style.display = 'none';
    if (state.modalOpen === 'settings') state.modalOpen = null;
    scheduleSyncHitRects();
  }

  function populateSettingsUI() {
    const s = state.settings;
    if (!s) return;
    const langSel = document.getElementById('selLanguage');
    if (langSel) langSel.value = s.language || 'auto';
    document.getElementById('setStorageDirInput').value = s.storageDir || '';

    document.querySelectorAll('#segDropAction .seg-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.val === s.dropAction);
    });
    document.querySelectorAll('#segMonitorMode .seg-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.val === s.monitorMode);
    });
    document.querySelectorAll('#segDockEdge .seg-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.val === (s.dockEdge || 'left'));
    });
    document.querySelectorAll('#segTriggerZone .seg-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.val === (s.triggerZoneMode || 'center'));
    });
    document.querySelectorAll('#segEdgeTriggerScope .seg-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.val === (s.edgeTriggerScope || 'block-fullscreen'));
    });

    document.getElementById('chkOrganizeSubfolders').checked = !!s.organizeBySubfolders;
    document.getElementById('chkSkipShortcuts').checked = !!s.skipDesktopShortcuts;
    document.getElementById('chkAutoWatchDesktop').checked = !!s.autoWatchDesktop;
    document.getElementById('chkEdgeAutoPopup').checked = s.edgeAutoPopup !== false;
    document.getElementById('chkShowEdgeHint').checked = !!s.showEdgeHint;
    document.getElementById('chkEnableShortcut').checked = !!s.enableShortcut;
    document.getElementById('chkOpenAtLogin').checked = !!s.openAtLogin;
    const calChk = document.getElementById('chkEnableCalendar');
    if (calChk) calChk.checked = s.enableCalendar !== false;
    renderExtRulesUI();

    document.getElementById('lblShortcutKey').textContent = s.globalShortcut || 'Alt + Space';

    const rw = document.getElementById('rngTriggerWidth');
    rw.value = String(s.edgeTriggerWidth ?? 4);
    document.getElementById('lblTriggerWidth').textContent = rw.value;

    const rd = document.getElementById('rngTriggerDelay');
    rd.value = String(s.edgeTriggerDelayMs ?? 80);
    document.getElementById('lblTriggerDelay').textContent = rd.value;

    const rh = document.getElementById('rngAutoHideDelay');
    rh.value = String(s.autoHideDelayMs ?? 160);
    document.getElementById('lblAutoHideDelay').textContent = rh.value;
  }

  async function patchSetting(patch) {
    const next = await api.updateSettings(patch);
    state.settings = next;
    renderDrawer();
    populateSettingsUI();
  }

  // ============================================================================
  // One-Click Organize Desktop Modal
  // ============================================================================
  async function openOrganizeModal() {
    closeTagArchiveBrowser();
    state.modalOpen = 'organize';
    organizeModal.style.display = 'flex';
    api.focusOverlay();
    scheduleSyncHitRects();

    const scan = await api.scanDesktop();
    state.organizeItems = (scan.items || []).map(it => ({ ...it, selected: true }));

    const banner = document.getElementById('orgBanner');
    const pubCount = state.organizeItems.filter(it => it.isPublicDesktop).length;
    if (scan.isSameAsVault) {
      banner.textContent = `当前保存目录与电脑桌面相同（${scan.desktopDir}）。如需将桌面文件整理到其他目录，请先在「偏好设置」中更改文件保存目录。`;
    } else if (pubCount > 0) {
      banner.textContent = `检测到桌面待整理项（含 ${pubCount} 个公用桌面软件图标）→ 目标保存目录：${state.settings.storageDir}。点击「开始收纳」时会弹出一次系统管理员确认，用于清理公用桌面上的图标。`;
    } else {
      banner.textContent = `检测到桌面目录：${scan.desktopDir} → 目标保存目录：${state.settings.storageDir}`;
    }

    renderOrganizeModalBody(scan.isSameAsVault);
  }

  function closeOrganizeModal() {
    organizeModal.style.display = 'none';
    if (state.modalOpen === 'organize') state.modalOpen = null;
    scheduleSyncHitRects();
  }

  function renderOrganizeModalBody(isSameAsVault = false) {
    const tagWrap = document.getElementById('orgTagSelectWrap');
    tagWrap.style.display = state.organizeMode === 'single' ? 'flex' : 'none';
    tagWrap.innerHTML = state.tags.map(t => `
      <button type="button" class="org-tag-pill ${state.organizeTargetTagId === t.id ? 'active' : ''}" data-org-tid="${escapeHtml(t.id)}">
        <span class="ntp-swatch" style="background:${escapeHtml(t.color)};width:10px;height:10px;"></span>
        <span>${escapeHtml(t.name)}</span>
      </button>
    `).join('');
    tagWrap.querySelectorAll('[data-org-tid]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.organizeTargetTagId = btn.dataset.orgTid;
        renderOrganizeModalBody(isSameAsVault);
      });
    });

    const listEl = document.getElementById('orgFileList');
    const summary = document.getElementById('orgSummary');
    const confirmBtn = document.getElementById('btnConfirmOrganize');
    const chkAll = document.getElementById('chkOrgSelectAll');

    const selected = state.organizeItems.filter(it => it.selected);
    const totalBytes = selected.reduce((a, b) => a + (b.size || 0), 0);
    summary.textContent = `已选 ${selected.length} / ${state.organizeItems.length} 项${totalBytes ? ' · ' + formatBytes(totalBytes) : ''}`;
    chkAll.checked = state.organizeItems.length > 0 && selected.length === state.organizeItems.length;
    confirmBtn.disabled = isSameAsVault || selected.length === 0;
    confirmBtn.style.opacity = confirmBtn.disabled ? '0.45' : '1';

    if (!state.organizeItems.length) {
      listEl.innerHTML = `<div class="ntp-mgr-empty" style="padding:26px 8px;">您的电脑桌面非常整洁，没有需要整理的文件。</div>`;
      return;
    }

    listEl.innerHTML = state.organizeItems.map((it, idx) => `
      <label class="org-file-row">
        <input type="checkbox" data-org-idx="${idx}" ${it.selected ? 'checked' : ''} />
        <span class="org-file-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>
        <span class="org-file-meta">${it.isSystemIcon ? '系统图标 · 应用' : ((it.isPublicDesktop ? '公用桌面 · ' : '') + escapeHtml(it.categoryLabel) + ' · ' + (it.isDirectory ? '文件夹' : formatBytes(it.size)))}</span>
      </label>
    `).join('');

    listEl.querySelectorAll('[data-org-idx]').forEach(chk => {
      chk.addEventListener('change', () => {
        const i = Number(chk.dataset.orgIdx);
        if (state.organizeItems[i]) state.organizeItems[i].selected = chk.checked;
        renderOrganizeModalBody(isSameAsVault);
      });
    });
  }

  // ============================================================================
  // Wire Static Events
  // ============================================================================
  btnPinDrawer.addEventListener('click', async () => {
    const nextPinned = !state.settings?.pinned;
    await patchSetting({ pinned: nextPinned });
    showToast(nextPinned ? '已开启左侧常驻显示' : '已关闭常驻（鼠标移开后自动收起）');
  });

  btnOpenSettings.addEventListener('click', openSettingsModal);
  document.getElementById('btnCloseSettings').addEventListener('click', closeSettingsModal);
  document.getElementById('btnDoneSettings').addEventListener('click', closeSettingsModal);
  settingsModal.addEventListener('mousedown', ev => {
    if (ev.target === settingsModal) closeSettingsModal();
  });

  document.getElementById('selLanguage')?.addEventListener('change', async ev => {
    await patchSetting({ language: ev.target.value });
    applyLanguageUI();
    renderDrawer();
    if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
    const chosenText = ev.target.options[ev.target.selectedIndex]?.textContent || ev.target.value;
    showToast(chosenText);
  });

  document.getElementById('btnSetPickDir').addEventListener('click', async () => {
    const res = await api.pickStorageDir();
    if (res && !res.canceled) {
      state.settings = res.settings;
      await refreshFiles();
      populateSettingsUI();
      if (res.migrated) {
        const label = res.usedDesktopHiddenVault ? t('mvMigDesktopVaultLabel') : `「${baseNameOfPath(res.storageDir)}」`;
        if (res.partial || res.errors?.length) {
          await refreshPendingMoveRecoveries();
          showToast(t('mvMigPartialSwitched', { moved: res.movedCount || 0, failed: res.errors?.length || 0 }));
        } else {
          showToast(t('mvMigSwitchedAndMoved', { target: label, count: res.movedCount || 0 }));
        }
      } else if (res.usedDesktopHiddenVault) {
        showToast(t('mvMigSwitchedDesktopVault'));
      } else {
        showToast(t('mvMigSwitchedDir', { target: baseNameOfPath(res.storageDir) }));
      }
    } else if (res && res.errorCode === 'SOURCE_DIR_UNREACHABLE') {
      showToast(t('mvMigSourceUnreachable', { dir: res.oldDir || '' }));
    } else if (res && res.hasUniqueStagedFiles) {
      await refreshPendingMoveRecoveries();
      showToast(t('mvMigFailedWithStaging', { failed: res.errors?.length || 1 }));
    }
  });
  document.getElementById('btnSetOpenDir').addEventListener('click', () => api.openStorageDir());
  document.getElementById('btnOpenAfdian')?.addEventListener('click', () => {
    api.openExternal('https://ifdian.net/a/tuckin');
  });
  document.getElementById('btnOpenGithub')?.addEventListener('click', () => {
    api.openExternal('https://github.com/Rain0916/tuck-in');
  });
  document.getElementById('btnSetAddLinkedFolder')?.addEventListener('click', async () => {
    const res = await api.pickAndAddLinkedFolder();
    if (res && !res.canceled && res.ok) {
      state.linkedFolders = res.linkedFolders || state.linkedFolders;
      renderDrawer();
      if (res.folder?.id) {
        closeSettingsModal();
        openTagArchiveBrowser(`__link__:${res.folder.id}`, false);
        showToast(res.existed ? `「${res.folder.name}」已在映射列表中` : `已映射本地文件夹「${res.folder.name}」`);
      }
    }
  });

  document.querySelectorAll('#segDropAction .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => patchSetting({ dropAction: btn.dataset.val }));
  });
  document.querySelectorAll('#segMonitorMode .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => patchSetting({ monitorMode: btn.dataset.val }));
  });
  document.querySelectorAll('#segDockEdge .seg-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      closeTagArchiveBrowser();
      await patchSetting({ dockEdge: btn.dataset.val });
      scheduleSyncHitRects();
      const map = { left: '左侧（从左往右）', right: '右侧（从右往左）', top: '顶部（从上往下）' };
      showToast(`已切换弹出位置：${map[btn.dataset.val] || btn.dataset.val}`);
    });
  });
  document.querySelectorAll('#segTriggerZone .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => patchSetting({ triggerZoneMode: btn.dataset.val }));
  });
  document.querySelectorAll('#segEdgeTriggerScope .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      patchSetting({ edgeTriggerScope: btn.dataset.val });
      const labels = {
        'block-fullscreen': '已切换：仅全屏应用禁止弹出（微信等普通窗口正常滑出）',
        'block-maximized': '已切换：全屏与最大化窗口均禁止弹出',
        'desktop-only': '已切换：仅回到桌面时边缘触发',
      };
      showToast(labels[btn.dataset.val] || '已更新触发规则');
    });
  });
  document.getElementById('chkEdgeAutoPopup').addEventListener('change', ev => {
    patchSetting({ edgeAutoPopup: ev.target.checked });
    showToast(ev.target.checked ? '已开启边缘滑入自动弹出' : '已关闭边缘滑入弹出（可点托盘或按快捷键展开）');
  });
  document.getElementById('chkOrganizeSubfolders').addEventListener('change', async ev => {
    await patchSetting({ organizeBySubfolders: ev.target.checked });
    await refreshFiles();
  });
  function renderExtRulesUI() {
    const listEl = document.getElementById('extRulesList');
    if (!listEl) return;
    // Show custom tags first, then default tags (every default tag shows its real current suffixes!)
    const ordered = [
      ...state.tags.filter(t => !t.isDefault),
      ...state.tags.filter(t => t.isDefault),
    ];
    listEl.innerHTML = ordered.map(t => {
      const exts = Array.isArray(t.extensions) ? t.extensions : [];
      const shown = exts.slice(0, 7);
      const moreCount = exts.length - shown.length;
      const chipsHtml = exts.length
        ? shown.map(e => `<span class="ext-chip">${escapeHtml(e)}</span>`).join('') + (moreCount > 0 ? `<span class="ext-chip" title="${escapeHtml(exts.join(' '))}">+${moreCount}</span>` : '')
        : `<span class="ext-chip-empty">${t.id === 'tag_red' ? '未匹配兜底' : '未设后缀'}</span>`;
      return `
        <div class="ext-rule-row" data-rule-tid="${escapeHtml(t.id)}">
          <div class="ext-rule-left">
            <span class="ntp-swatch" style="background:${escapeHtml(t.color)};"></span>
            <span class="ext-rule-name">${escapeHtml(t.name)}</span>
            <span class="ext-rule-chips">${chipsHtml}</span>
          </div>
          <div class="ext-rule-actions">
            <button type="button" class="mini-action-btn" style="height:22px;padding:0 7px;font-size:10.5px;" data-edit-ext="${escapeHtml(t.id)}">改后缀</button>
            ${!t.isDefault ? `<button type="button" class="ntp-del-btn" data-del-rule="${escapeHtml(t.id)}">删除</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('[data-edit-ext]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tid = btn.dataset.editExt;
        const tag = getTagById(tid);
        const row = listEl.querySelector(`.ext-rule-row[data-rule-tid="${CSS.escape(tid)}"]`);
        if (!tag || !row) return;
        const curStr = (tag.extensions || []).join(' ');
        row.classList.add('is-editing');
        row.innerHTML = `
          <div class="ext-rule-edit-bar">
            <div style="display:inline-flex;align-items:center;gap:6px;">
              <span class="ntp-swatch" style="background:${escapeHtml(tag.color)};"></span>
              <span class="ext-rule-name">${escapeHtml(tag.name)}</span>
              <span style="font-size:10.5px;color:#828282;">（支持多个后缀，空格或逗号分隔）</span>
            </div>
            <div style="display:inline-flex;align-items:center;gap:5px;">
              ${tag.isDefault ? '<button type="button" class="mini-action-btn" style="height:22px;padding:0 7px;font-size:10.5px;" data-reset-ext>恢复默认</button>' : ''}
              <button type="button" class="btn-hi" style="height:22px;padding:0 9px;font-size:10.5px;" data-save-ext>保存</button>
              <button type="button" class="mini-action-btn" style="height:22px;padding:0 7px;font-size:10.5px;" data-cancel-ext>取消</button>
            </div>
          </div>
          <input type="text" class="ext-rule-edit-inp" value="${escapeHtml(curStr)}" placeholder="输入多个后缀，如 .docx .pptx .pdf .xxx .yyy" />
        `;
        const inp = row.querySelector('.ext-rule-edit-inp');
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
        const doSave = async () => {
          const res = await api.setTagExtensions(tid, inp.value);
          if (res?.ok) {
            state.tags = res.tags;
            renderExtRulesUI();
            showToast(`已保存「${tag.name}」的 ${res.tag.extensions.length} 个后缀规则`);
          }
        };
        row.querySelector('[data-save-ext]')?.addEventListener('click', doSave);
        row.querySelector('[data-cancel-ext]')?.addEventListener('click', renderExtRulesUI);
        row.querySelector('[data-reset-ext]')?.addEventListener('click', async () => {
          const res = await api.resetTagExtensions(tid);
          if (res?.ok) {
            state.tags = res.tags;
            renderExtRulesUI();
            showToast(`已恢复「${tag.name}」的默认后缀列表`);
          }
        });
        inp.addEventListener('keydown', ke => {
          if (ke.key === 'Enter') { ke.preventDefault(); doSave(); }
          if (ke.key === 'Escape') { ke.preventDefault(); renderExtRulesUI(); }
        });
      });
    });

    listEl.querySelectorAll('[data-del-rule]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const tid = btn.dataset.delRule;
        const res = await api.deleteCustomTag(tid);
        if (res?.ok) {
          state.tags = res.tags;
          state.files = res.files;
          if (state.activeTagId === tid) closeTagArchiveBrowser();
          renderDrawer();
          renderExtRulesUI();
          showToast('已删除自定义后缀标签');
        }
      });
    });
  }

  document.getElementById('chkSkipShortcuts').addEventListener('change', ev => {
    patchSetting({ skipDesktopShortcuts: ev.target.checked });
  });
  document.getElementById('chkAutoWatchDesktop').addEventListener('change', ev => {
    const on = ev.target.checked;
    patchSetting({ autoWatchDesktop: on });
    showToast(on ? '已开启：拖入或保存到桌面的新文件将自动收纳' : '已关闭桌面实时自动收纳');
  });

  document.getElementById('btnAddRuleTag')?.addEventListener('click', async () => {
    const color = document.getElementById('inpRuleColor')?.value || '#ec4899';
    const nameInp = document.getElementById('inpRuleName');
    const extsInp = document.getElementById('inpRuleExts');
    const name = (nameInp?.value || '').trim();
    const extsRaw = (extsInp?.value || '').trim();
    if (!name && !extsRaw) {
      showToast('请输入标签名或文件后缀（如 .docx .pdf .xxx）');
      return;
    }
    const res = await api.addCustomTag(color, name, extsRaw);
    if (res?.ok) {
      state.tags = res.tags;
      if (nameInp) nameInp.value = '';
      if (extsInp) extsInp.value = '';
      renderDrawer();
      renderExtRulesUI();
      showToast(`已创建自定义收纳标签「${res.tag.name}」`);
    }
  });
  document.getElementById('chkShowEdgeHint').addEventListener('change', ev => {
    patchSetting({ showEdgeHint: ev.target.checked });
  });

  // Freely draggable edge-hint strip (press & drag along Left / Right / Top screen edges!)
  const edgeHintPillEl = document.getElementById('edgeHintPill');
  function applyEdgeHintCssPos(edge, ratio) {
    const e = edge || state.settings?.dockEdge || 'left';
    const r = Number.isFinite(Number(ratio)) ? Math.max(0.05, Math.min(0.95, Number(ratio))) : 0.5;
    if (e === 'top') {
      const viewW = window.innerWidth >= 480 ? window.innerWidth : (window.screen?.availWidth || 1280);
      const px = Math.round(64 + Math.max(1, viewW - 128) * r);
      document.documentElement.style.setProperty('--edge-hint-pos', `${px}px`);
    } else {
      const viewH = window.innerHeight >= 360 ? window.innerHeight : (window.screen?.availHeight || 720);
      const px = Math.round(64 + Math.max(1, viewH - 128) * r);
      document.documentElement.style.setProperty('--edge-hint-pos', `${px}px`);
    }
  }
  if (edgeHintPillEl) {
    edgeHintPillEl.title = t('edgeHintDragTitle');
    let draggingHint = false;
    let activePointerId = null;
    edgeHintPillEl.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      draggingHint = true;
      activePointerId = ev.pointerId;
      try { edgeHintPillEl.setPointerCapture(ev.pointerId); } catch {}
      api.startEdgeHintDrag();
    });
    const finishHintDrag = (ev, commit = true) => {
      if (!draggingHint) return;
      draggingHint = false;
      const pid = ev?.pointerId ?? activePointerId;
      activePointerId = null;
      try { if (pid != null && edgeHintPillEl.hasPointerCapture?.(pid)) edgeHintPillEl.releasePointerCapture(pid); } catch {}
      if (commit) api.endEdgeHintDrag();
      else api.cancelEdgeHintDrag();
    };
    edgeHintPillEl.addEventListener('pointerup', ev => finishHintDrag(ev, true));
    edgeHintPillEl.addEventListener('pointercancel', ev => finishHintDrag(ev, false));
    edgeHintPillEl.addEventListener('lostpointercapture', ev => finishHintDrag(ev, false));
    window.addEventListener('mouseup', ev => finishHintDrag(ev, true));
    window.addEventListener('blur', () => finishHintDrag(null, false));
    window.addEventListener('beforeunload', () => finishHintDrag(null, false));
    window.addEventListener('keydown', ev => {
      if (draggingHint && ev.key === 'Escape') {
        ev.preventDefault();
        finishHintDrag(null, false);
      }
    });
  }
  api.onEdgeHintDragging(info => {
    const active = !!info?.active;
    document.body.classList.toggle('dragging-edge-hint', active);
    if (info?.dockEdge) {
      document.body.classList.remove('dock-left', 'dock-right', 'dock-top');
      document.body.classList.add(`dock-${info.dockEdge}`);
    }
    if (Number.isFinite(Number(info?.ratio))) {
      applyEdgeHintCssPos(info.dockEdge, info.ratio);
    }
  });
  document.getElementById('chkEnableShortcut').addEventListener('change', ev => {
    patchSetting({ enableShortcut: ev.target.checked });
  });
  document.getElementById('chkOpenAtLogin').addEventListener('change', ev => {
    patchSetting({ openAtLogin: ev.target.checked });
  });
  document.getElementById('chkEnableCalendar')?.addEventListener('change', async ev => {
    const on = ev.target.checked;
    await patchSetting({ enableCalendar: on });
    if (!on && state.activeTagId === '__calendar__') closeTagArchiveBrowser();
    showToast(on ? '已开启万年历与每日待办提醒' : '已关闭万年历功能');
  });

  document.getElementById('btnExportConfig')?.addEventListener('click', async () => {
    const res = await api.exportConfigBackup();
    if (res?.canceled) return;
    if (res?.ok) {
      showToast(`配置已导出至：${baseNameOfPath(res.filePath)}`);
    } else {
      showToast(res?.error || '导出配置失败');
    }
  });

  document.getElementById('btnImportConfig')?.addEventListener('click', async () => {
    const res = await api.importConfigBackup();
    if (res?.canceled) return;
    if (res?.ok) {
      state.settings = res.settings;
      state.tags = res.tags || state.tags;
      state.files = res.files || state.files;
      if (res.linkedFolders) state.linkedFolders = res.linkedFolders;
      if (res.calendarTodos) state.calendarTodos = res.calendarTodos;
      renderDrawer();
      populateSettingsUI();
      if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
      const dirNote = res.keptLocalDir ? '（原电脑目录不存在，已保留本机保存目录）' : '';
      showToast(`已导入 ${res.tagCount || state.tags.length} 个标签与全部偏好设置${dirNote}`);
    } else {
      showToast(res?.error || '导入配置失败');
    }
  });

  const bindRange = (id, lblId, key) => {
    const el = document.getElementById(id);
    const lbl = document.getElementById(lblId);
    el.addEventListener('input', () => { lbl.textContent = el.value; });
    el.addEventListener('change', () => patchSetting({ [key]: Number(el.value) }));
  };
  bindRange('rngTriggerWidth', 'lblTriggerWidth', 'edgeTriggerWidth');
  bindRange('rngTriggerDelay', 'lblTriggerDelay', 'edgeTriggerDelayMs');
  bindRange('rngAutoHideDelay', 'lblAutoHideDelay', 'autoHideDelayMs');

  // Footer buttons
  btnOpenVaultDir.addEventListener('click', () => api.openStorageDir());
  btnChangeVaultDir.addEventListener('click', async () => {
    const res = await api.pickStorageDir();
    if (res && !res.canceled) {
      state.settings = res.settings;
      await refreshFiles();
      if (res.migrated) {
        const label = res.usedDesktopHiddenVault ? t('mvMigDesktopVaultLabel') : `「${baseNameOfPath(res.storageDir)}」`;
        if (res.partial || res.errors?.length) {
          await refreshPendingMoveRecoveries();
          showToast(t('mvMigPartialSwitched', { moved: res.movedCount || 0, failed: res.errors?.length || 0 }));
        } else {
          showToast(t('mvMigSwitchedAndMoved', { target: label, count: res.movedCount || 0 }));
        }
      } else if (res.usedDesktopHiddenVault) {
        showToast(t('mvMigSwitchedDesktopVault'));
      } else {
        showToast(t('mvMigSwitchedDir', { target: baseNameOfPath(res.storageDir) }));
      }
    } else if (res && res.errorCode === 'SOURCE_DIR_UNREACHABLE') {
      showToast(t('mvMigSourceUnreachable', { dir: res.oldDir || '' }));
    } else if (res && res.hasUniqueStagedFiles) {
      await refreshPendingMoveRecoveries();
      showToast(t('mvMigFailedWithStaging', { failed: res.errors?.length || 1 }));
    }
  });
  btnOrganizeDesktop.addEventListener('click', openOrganizeModal);
  btnQuickImport.addEventListener('click', async () => {
    const activeTag = state.activeTagId && !state.activeTagId.startsWith('__') ? state.activeTagId : null;
    const res = await api.pickAndImportFiles(activeTag);
    if (res && !res.canceled) {
      state.files = res.files;
      state.tags = res.tags;
      renderDrawer();
      openTagArchiveBrowser(activeTag || '__all__', true);
      if (res.added?.length) showToast(`已收纳 ${res.added.length} 个文件`);
    }
  });

  // Organize modal buttons
  document.getElementById('btnCloseOrganize').addEventListener('click', closeOrganizeModal);
  document.getElementById('btnCancelOrganize').addEventListener('click', closeOrganizeModal);
  organizeModal.addEventListener('mousedown', ev => {
    if (ev.target === organizeModal) closeOrganizeModal();
  });
  document.querySelectorAll('#segOrgMode .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.organizeMode = btn.dataset.val;
      document.querySelectorAll('#segOrgMode .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderOrganizeModalBody();
    });
  });
  document.getElementById('chkOrgSelectAll').addEventListener('change', ev => {
    const v = ev.target.checked;
    state.organizeItems.forEach(it => { it.selected = v; });
    renderOrganizeModalBody();
  });
  document.getElementById('btnConfirmOrganize').addEventListener('click', async () => {
    const paths = state.organizeItems.filter(it => it.selected).map(it => it.fullPath);
    if (!paths.length) return;
    try {
      const res = await api.organizeDesktop({
        filePaths: paths,
        mode: state.organizeMode,
        targetTagId: state.organizeTargetTagId,
      });
      if (res?.files) {
        state.files = res.files;
        if (res.tags) state.tags = res.tags;
        closeOrganizeModal();
        renderDrawer();
        openTagArchiveBrowser(state.organizeMode === 'single' ? state.organizeTargetTagId : '__all__', true);
      }
      if (Array.isArray(res?.pendingAdminRemovals) && res.pendingAdminRemovals.length > 0) {
        openPublicDesktopCleanupConfirmModal(res.pendingAdminRemovals, res.movedCount || 0);
      } else if (res?.ok) {
        showToast(`已成功整理 ${res.movedCount} 个桌面文件到保存目录`);
      } else if (res?.movedCount > 0 && res?.errors?.length) {
        await refreshPendingMoveRecoveries();
        showToast(t('mvMigPartialSwitched', { moved: res.movedCount, failed: res.errors.length }));
      } else {
        await refreshPendingMoveRecoveries();
        showToast(res?.errors?.[0]?.error || res?.error || '整理失败');
      }
    } catch (err) {
      showToast(`整理失败：${err?.message || err}`);
    }
  });

  // Instant Full-Disk Global Search box (Everything-style)
  const searchWrapEl = drawerSearch.closest('.drawer-search-wrap') || drawerSearch;
  const openSearchIfHasQuery = () => {
    const q = drawerSearch.value.trim();
    if (!q) return;
    state.searchQuery = drawerSearch.value;
    if (state.activeTagId !== '__search__') {
      openTagArchiveBrowser('__search__', true, searchWrapEl);
    } else {
      runGlobalSearchNow();
    }
  };
  searchWrapEl.addEventListener('mouseenter', () => {
    trySidebarHover(() => openSearchIfHasQuery(), searchWrapEl);
  });
  searchWrapEl.addEventListener('click', ev => {
    if (ev.target && ev.target.closest('#btnClearSearch')) return;
    state.hasPointerMovedSinceOpen = true;
    state.pendingHoverAction = null;
    if (typeof api.warmupSearchIndex === 'function') api.warmupSearchIndex().catch(() => {});
    openSearchIfHasQuery();
  });
  drawerSearch.addEventListener('focus', () => {
    api.focusOverlay();
    scheduleSyncHitRects();
    if (typeof api.warmupSearchIndex === 'function') api.warmupSearchIndex().catch(() => {});
    openSearchIfHasQuery();
  });
  drawerSearch.addEventListener('compositionend', () => {
    state.searchQuery = drawerSearch.value;
    if (state.searchQuery.trim()) {
      if (state.activeTagId !== '__search__') openTagArchiveBrowser('__search__', true, searchWrapEl);
      else runGlobalSearchNow();
    }
  });
  drawerSearch.addEventListener('blur', scheduleSyncHitRects);
  drawerSearch.addEventListener('input', () => {
    state.searchQuery = drawerSearch.value;
    const q = state.searchQuery.trim();
    btnClearSearch.style.display = q ? 'inline-flex' : 'none';
    if (q) {
      if (state.activeTagId && state.activeTagId !== '__search__') {
        state.prevActiveViewBeforeSearch = state.activeTagId;
      }
      if (state.activeTagId !== '__search__') {
        openTagArchiveBrowser('__search__', true);
      } else {
        runGlobalSearchNow();
      }
    } else {
      state.globalSearchItems = [];
      state.globalSearchTotal = 0;
      if (state.activeTagId === '__search__') {
        if (state.prevActiveViewBeforeSearch) {
          const prev = state.prevActiveViewBeforeSearch;
          state.prevActiveViewBeforeSearch = null;
          openTagArchiveBrowser(prev, true);
        } else {
          closeTagArchiveBrowser();
        }
      }
    }
  });
  drawerSearch.addEventListener('keydown', ev => {
    if (state.activeTagId !== '__search__') return;
    const items = state.globalSearchItems || [];
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      if (!items.length) return;
      state.globalSearchSelectedIdx = Math.min(items.length - 1, state.globalSearchSelectedIdx + 1);
      const listEl = document.querySelector('#gsResultsBody');
      if (listEl) {
        listEl.querySelectorAll('.gs-row').forEach(r => {
          const active = Number(r.dataset.gsIdx) === state.globalSearchSelectedIdx;
          r.classList.toggle('is-active', active);
          if (active) r.scrollIntoView({ block: 'nearest' });
        });
      }
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!items.length) return;
      state.globalSearchSelectedIdx = Math.max(0, state.globalSearchSelectedIdx - 1);
      const listEl = document.querySelector('#gsResultsBody');
      if (listEl) {
        listEl.querySelectorAll('.gs-row').forEach(r => {
          const active = Number(r.dataset.gsIdx) === state.globalSearchSelectedIdx;
          r.classList.toggle('is-active', active);
          if (active) r.scrollIntoView({ block: 'nearest' });
        });
      }
    } else if (ev.key === 'Enter') {
      const it = items[state.globalSearchSelectedIdx];
      if (it) {
        ev.preventDefault();
        api.openFile(it.fullPath);
      }
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      drawerSearch.value = '';
      state.searchQuery = '';
      btnClearSearch.style.display = 'none';
      closeTagArchiveBrowser();
      drawerSearch.blur();
    }
  });
  btnClearSearch.addEventListener('click', () => {
    drawerSearch.value = '';
    state.searchQuery = '';
    btnClearSearch.style.display = 'none';
    state.globalSearchItems = [];
    state.globalSearchTotal = 0;
    if (state.activeTagId === '__search__') {
      if (state.prevActiveViewBeforeSearch) {
        const prev = state.prevActiveViewBeforeSearch;
        state.prevActiveViewBeforeSearch = null;
        openTagArchiveBrowser(prev, true);
      } else {
        closeTagArchiveBrowser();
      }
    } else {
      renderDrawer();
      if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
    }
  });

  // ============================================================================
  // Apple-style Quick Look Preview Modal (Spacebar / Eye Button / ← → Switch)
  // ============================================================================
  function closeQuickLook() {
    const stage = document.getElementById('qlStage');
    if (stage) {
      stage.querySelectorAll('video, audio').forEach(m => {
        try { m.pause(); m.removeAttribute('src'); m.load(); } catch {}
      });
      stage.innerHTML = '';
    }
    quickLookModal.style.display = 'none';
    if (state.modalOpen === 'quicklook') state.modalOpen = null;
    scheduleSyncHitRects();
  }

  async function renderQuickLookItem() {
    const file = state.qlFiles[state.qlIndex];
    if (!file) { closeQuickLook(); return; }

    const fTag = file.tagId ? getTagById(file.tagId) : null;
    const dotEl = document.getElementById('qlTagDot');
    if (dotEl) dotEl.style.background = fTag ? fTag.color : '#686868';
    document.getElementById('qlFileName').textContent = file.name;
    document.getElementById('qlFileMeta').textContent = `${file.isDirectory ? '文件夹' : formatBytes(file.size)} · ${formatDateShort(file.mtimeMs)}`;
    document.getElementById('qlCounter').textContent = `${state.qlIndex + 1} / ${state.qlFiles.length}`;
    document.getElementById('btnQlPrev').disabled = state.qlIndex <= 0;
    document.getElementById('btnQlNext').disabled = state.qlIndex >= state.qlFiles.length - 1;

    const stage = document.getElementById('qlStage');
    stage.querySelectorAll('video, audio').forEach(m => {
      try { m.pause(); m.removeAttribute('src'); m.load(); } catch {}
    });
    stage.innerHTML = `<div class="ql-generic-wrap"><span>正在加载预览...</span></div>`;

    const mediaUrl = file.relPath
      ? api.getMediaUrl(file.relPath, file.mtimeMs, file.linkId)
      : api.getAbsMediaUrl(file.fullPath, file.mtimeMs);
    const reqIdx = state.qlIndex;

    if (file.category === 'image') {
      stage.innerHTML = `<img class="ql-image" src="${escapeHtml(mediaUrl)}" alt="${escapeHtml(file.name)}" />`;
      return;
    }

    if (file.category === 'video') {
      stage.innerHTML = `<video class="ql-video" src="${escapeHtml(mediaUrl)}" controls autoplay playsinline></video>`;
      return;
    }

    const ql = await api.getQuickLook(file.fullPath, file.isDirectory);
    if (state.modalOpen !== 'quicklook' || state.qlIndex !== reqIdx) return;

    if (file.category === 'audio') {
      const coverHtml = ql?.coverDataUrl
        ? `<img src="${escapeHtml(ql.coverDataUrl)}" alt="" />`
        : getCategorySvg('audio');
      stage.innerHTML = `
        <div class="ql-audio-wrap">
          <div class="ql-audio-cover">${coverHtml}</div>
          <div style="font-size:14px;font-weight:600;color:#f0f0f0;text-align:center;word-break:break-all;">${escapeHtml(file.name)}</div>
          <audio class="ql-audio-player" src="${escapeHtml(mediaUrl)}" controls autoplay></audio>
        </div>
      `;
      return;
    }

    if (ql?.kind === 'psd-image' && ql.dataUrl) {
      let psdZoom = 1;
      const metaBits = [
        ql.ext || 'PSD',
        (ql.width && ql.height) ? `${ql.width} × ${ql.height}` : '',
        ql.colorModeLabel || '',
        ql.depth ? `${ql.depth}-bit` : '',
      ].filter(Boolean).join(' · ');
      stage.innerHTML = `
        <div class="ql-pdf-wrap">
          <div class="ql-subbar">
            <span>${escapeHtml(metaBits)}</span>
            <div class="ql-subbar-group">
              <button type="button" id="qlPsdZoomOut" class="ql-sheet-tab">－</button>
              <span id="qlPsdZoomLbl" style="min-width:44px;text-align:center;font-variant-numeric:tabular-nums;">100%</span>
              <button type="button" id="qlPsdZoomIn" class="ql-sheet-tab">＋</button>
            </div>
          </div>
          <div class="ql-psd-stage">
            <img id="qlPsdImg" class="ql-psd-img" src="${escapeHtml(ql.dataUrl)}" alt="${escapeHtml(file.name)}" />
          </div>
        </div>
      `;
      const imgEl = stage.querySelector('#qlPsdImg');
      const zoomLbl = stage.querySelector('#qlPsdZoomLbl');
      const applyPsdZoom = () => {
        if (zoomLbl) zoomLbl.textContent = `${Math.round(psdZoom * 100)}%`;
        if (imgEl) {
          imgEl.style.transform = psdZoom === 1 ? '' : `scale(${psdZoom})`;
          imgEl.style.transformOrigin = 'center center';
        }
      };
      stage.querySelector('#qlPsdZoomOut')?.addEventListener('click', () => {
        psdZoom = Math.max(0.25, +(psdZoom - 0.25).toFixed(2));
        applyPsdZoom();
      });
      stage.querySelector('#qlPsdZoomIn')?.addEventListener('click', () => {
        psdZoom = Math.min(4, +(psdZoom + 0.25).toFixed(2));
        applyPsdZoom();
      });
      return;
    }

    if (ql?.kind === 'pdf') {
      const isAiDoc = !!ql.isAi;
      let pdfScale = 1.15;
      let activePdfDoc = null;
      stage.innerHTML = `
        <div class="ql-pdf-wrap">
          <div class="ql-subbar">
            <span id="qlPdfInfo">${isAiDoc ? '正在渲染 AI 矢量画板...' : '正在渲染 PDF 页面...'}</span>
            <div class="ql-subbar-group">
              <button type="button" id="qlPdfZoomOut" class="ql-sheet-tab">－</button>
              <span id="qlPdfZoomLbl" style="min-width:44px;text-align:center;font-variant-numeric:tabular-nums;">100%</span>
              <button type="button" id="qlPdfZoomIn" class="ql-sheet-tab">＋</button>
            </div>
          </div>
          <div id="qlPdfPages" class="ql-pdf-pages"></div>
        </div>
      `;
      const pagesEl = stage.querySelector('#qlPdfPages');
      const infoEl = stage.querySelector('#qlPdfInfo');
      const zoomLbl = stage.querySelector('#qlPdfZoomLbl');
      let renderToken = 0;

      const renderAllPdfPages = async () => {
        if (!activePdfDoc || !pagesEl?.isConnected) return;
        const myToken = ++renderToken;
        const total = activePdfDoc.numPages;
        const maxRender = Math.min(total, 40);
        if (zoomLbl) zoomLbl.textContent = `${Math.round((pdfScale / 1.15) * 100)}%`;
        const unit = isAiDoc ? '个画板' : '页';
        if (infoEl) infoEl.textContent = total > maxRender ? `共 ${total} ${unit}（已渲染前 ${maxRender} ${unit}）` : `共 ${total} ${unit}`;
        pagesEl.innerHTML = '';
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const availW = Math.max(360, (pagesEl.clientWidth || 760) - 48);

        for (let p = 1; p <= maxRender; p++) {
          if (myToken !== renderToken || state.modalOpen !== 'quicklook' || state.qlIndex !== reqIdx) return;
          const page = await activePdfDoc.getPage(p);
          const vp0 = page.getViewport({ scale: 1 });
          const fitScale = (availW / Math.max(1, vp0.width)) * (pdfScale / 1.15);
          const vp = page.getViewport({ scale: fitScale * dpr });
          const cssW = Math.round(vp.width / dpr);
          const cssH = Math.round(vp.height / dpr);

          const box = document.createElement('div');
          box.className = 'ql-pdf-page-box';
          box.style.width = `${cssW}px`;
          box.style.height = `${cssH}px`;
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(vp.width));
          canvas.height = Math.max(1, Math.round(vp.height));
          canvas.style.width = `${cssW}px`;
          canvas.style.height = `${cssH}px`;
          const ctx = canvas.getContext('2d', { alpha: false });
          if (isAiDoc) {
            drawCheckerboard(ctx, canvas.width, canvas.height, Math.round(14 * dpr));
          } else {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
          }
          box.appendChild(canvas);
          pagesEl.appendChild(box);

          const numEl = document.createElement('div');
          numEl.className = 'ql-pdf-page-num';
          numEl.textContent = `${p} / ${total}`;
          pagesEl.appendChild(numEl);

          await page.render({ canvasContext: ctx, viewport: vp, background: isAiDoc ? 'rgba(0,0,0,0)' : '#ffffff' }).promise;
          page.cleanup();
        }
      };

      stage.querySelector('#qlPdfZoomOut')?.addEventListener('click', () => {
        pdfScale = Math.max(0.65, Number((pdfScale - 0.18).toFixed(2)));
        renderAllPdfPages();
      });
      stage.querySelector('#qlPdfZoomIn')?.addEventListener('click', () => {
        pdfScale = Math.min(2.3, Number((pdfScale + 0.18).toFixed(2)));
        renderAllPdfPages();
      });

      try {
        const pdfjs = await loadPdfJs();
        const resp = await fetch(mediaUrl);
        if (!resp.ok) throw new Error('fetch failed');
        const ab = await resp.arrayBuffer();
        const task = pdfjs.getDocument({
          data: new Uint8Array(ab),
          cMapUrl: PDFJS_BASE_URL + 'cmaps/',
          cMapPacked: true,
          standardFontDataUrl: PDFJS_BASE_URL + 'standard_fonts/',
        });
        activePdfDoc = await task.promise;
        if (state.modalOpen !== 'quicklook' || state.qlIndex !== reqIdx) {
          try { await activePdfDoc.destroy(); } catch {}
          return;
        }
        await renderAllPdfPages();
      } catch {
        if (state.modalOpen === 'quicklook' && state.qlIndex === reqIdx) {
          stage.innerHTML = `<iframe class="ql-pdf-frame" src="${escapeHtml(mediaUrl)}"></iframe>`;
        }
      }
      return;
    }

    if (ql?.kind === 'docx-html' && ql.html) {
      stage.innerHTML = `
        <div class="ql-docx-wrap">
          <article class="ql-docx-paper">${ql.html}</article>
        </div>
      `;
      return;
    }

    if (ql?.kind === 'sheet' && Array.isArray(ql.sheets) && ql.sheets.length) {
      let activeIdx = 0;
      stage.innerHTML = `
        <div class="ql-sheet-wrap">
          <div class="ql-subbar">
            <div id="qlSheetTabs" class="ql-subbar-group"></div>
            <span id="qlSheetInfo" style="flex-shrink:0;"></span>
          </div>
          <div id="qlSheetScroll" class="ql-sheet-scroll"></div>
        </div>
      `;
      const tabsEl = stage.querySelector('#qlSheetTabs');
      const infoEl = stage.querySelector('#qlSheetInfo');
      const scrollEl = stage.querySelector('#qlSheetScroll');

      const renderSheetTab = idx => {
        activeIdx = idx;
        const sh = ql.sheets[idx] || ql.sheets[0];
        const rows = sh?.rows || [];
        tabsEl.innerHTML = ql.sheets.map((s, i) => `
          <button type="button" class="ql-sheet-tab ${i === activeIdx ? 'active' : ''}" data-sh-idx="${i}">${escapeHtml(s.name)}</button>
        `).join('');
        tabsEl.querySelectorAll('[data-sh-idx]').forEach(b => {
          b.addEventListener('click', () => renderSheetTab(Number(b.dataset.shIdx)));
        });
        const colCount = rows[0]?.length || 0;
        infoEl.textContent = `${rows.length} 行 × ${colCount} 列`;
        if (!rows.length) {
          scrollEl.innerHTML = '<div class="ql-generic-wrap">此工作表为空</div>';
          return;
        }
        const headCells = rows[0].map(c => `<th title="${escapeHtml(c)}">${escapeHtml(c)}</th>`).join('');
        const bodyRows = rows.slice(1).map((r, ri) =>
          `<tr><td class="ql-sheet-rownum">${ri + 2}</td>${r.map(c => `<td title="${escapeHtml(c)}">${escapeHtml(c)}</td>`).join('')}</tr>`
        ).join('');
        scrollEl.innerHTML = `
          <table class="ql-sheet-table">
            <thead><tr><th class="ql-sheet-rownum">1</th>${headCells}</tr></thead>
            <tbody>${bodyRows}</tbody>
          </table>
        `;
      };
      renderSheetTab(0);
      return;
    }

    if (ql?.kind === 'pptx' && Array.isArray(ql.slides) && ql.slides.length) {
      const mediaMap = ql.mediaMap || {};
      const ratio = (ql.slideWidth && ql.slideHeight) ? `${ql.slideWidth} / ${ql.slideHeight}` : '16 / 9';
      let mode = 'visual';

      stage.innerHTML = `
        <div class="ql-pptx-shell">
          <div class="ql-subbar">
            <span>共 ${ql.totalSlides || ql.slides.length} 页幻灯片</span>
            <div class="ql-subbar-group">
              <button type="button" class="ql-sheet-tab active" data-ppt-mode="visual">幻灯片视图</button>
              <button type="button" class="ql-sheet-tab" data-ppt-mode="outline">纯文字大纲</button>
            </div>
          </div>
          <div id="qlPptxWrap" class="ql-pptx-wrap"></div>
        </div>
      `;
      const wrapEl = stage.querySelector('#qlPptxWrap');

      const renderPptxMode = () => {
        stage.querySelectorAll('[data-ppt-mode]').forEach(b => b.classList.toggle('active', b.dataset.pptMode === mode));
        if (mode === 'outline') {
          wrapEl.innerHTML = ql.slides.map(sl => `
            <section class="ql-slide-card">
              <div class="ql-slide-head">
                <div class="ql-slide-title">${escapeHtml(sl.title || `第 ${sl.index} 页`)}</div>
                <span class="ql-slide-num">${sl.index} / ${ql.totalSlides || ql.slides.length}</span>
              </div>
              <div class="ql-slide-lines">${(sl.lines || []).map(l => `<div>${escapeHtml(l)}</div>`).join('') || '<div style="color:#777;">（此页无文字内容）</div>'}</div>
            </section>
          `).join('');
          return;
        }

        const isDarkHex = hex => {
          if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return false;
          const r = parseInt(hex.slice(1, 3), 16);
          const g = parseInt(hex.slice(3, 5), 16);
          const b = parseInt(hex.slice(5, 7), 16);
          return (r * 0.299 + g * 0.587 + b * 0.114) < 130;
        };

        wrapEl.innerHTML = ql.slides.map(sl => {
          const bgStyle = sl.bgColor ? `background:${escapeHtml(sl.bgColor)};` : '';
          const bgImgUrl = sl.bgMediaKey ? mediaMap[sl.bgMediaKey] : null;
          const bgImgHtml = bgImgUrl ? `<img class="ql-slide-bg-img" src="${escapeHtml(bgImgUrl)}" alt="" />` : '';
          const defaultTextColor = isDarkHex(sl.bgColor) ? '#f2f2f2' : '#1e1e1e';

          const elsHtml = (sl.elements || []).map(el => {
            const posStyle = `left:${el.x}%;top:${el.y}%;width:${el.w}%;height:${el.h}%;`;
            if (el.type === 'img') {
              const src = mediaMap[el.mediaKey];
              if (!src) return '';
              return `<img class="ql-slide-el-img" style="${posStyle}" src="${escapeHtml(src)}" alt="" />`;
            }
            if (el.type === 'text') {
              const fillCss = el.fill ? `background:${escapeHtml(el.fill)};border-radius:3px;` : '';
              const txtColor = el.color || (el.fill ? (isDarkHex(el.fill) ? '#f5f5f5' : '#1c1c1c') : defaultTextColor);
              // Scale PowerPoint pt to ~780px canvas width (~0.62x factor, clamped cleanly)
              const px = Math.max(9, Math.min(28, Math.round((el.fontPt || 14) * 0.62)));
              const alignCss = `text-align:${el.align || 'left'};`;
              const boldCss = el.bold ? 'font-weight:700;' : '';
              const linesHtml = (el.lines || []).map(l => `<div>${escapeHtml(l)}</div>`).join('');
              return `<div class="ql-slide-el-text" style="${posStyle}${fillCss}color:${escapeHtml(txtColor)};font-size:${px}px;${alignCss}${boldCss}">${linesHtml}</div>`;
            }
            return '';
          }).join('');

          return `
            <div class="ql-slide-stage-wrap">
              <div class="ql-slide-canvas" style="aspect-ratio:${escapeHtml(ratio)};${bgStyle}">
                ${bgImgHtml}
                ${elsHtml}
              </div>
              <div class="ql-slide-caption-bar">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(sl.title || `第 ${sl.index} 页`)}</span>
                <span style="flex-shrink:0;">第 ${sl.index} / ${ql.totalSlides || ql.slides.length} 页</span>
              </div>
            </div>
          `;
        }).join('');
      };

      stage.querySelectorAll('[data-ppt-mode]').forEach(btn => {
        btn.addEventListener('click', () => {
          mode = btn.dataset.pptMode;
          renderPptxMode();
        });
      });
      renderPptxMode();
      return;
    }

    if ((ql?.kind === 'text' || ql?.kind === 'office') && ql.text) {
      stage.innerHTML = `<div class="ql-text-view">${escapeHtml(ql.text)}</div>`;
      return;
    }

    if (ql?.kind === 'office' && ql.coverDataUrl) {
      stage.innerHTML = `<img class="ql-image" src="${escapeHtml(ql.coverDataUrl)}" alt="${escapeHtml(file.name)}" />`;
      return;
    }

    if (ql?.kind === 'folder') {
      const rows = (ql.items || []).map(it => `
        <div class="ql-folder-row">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${it.isDirectory ? '[文件夹] ' : ''}${escapeHtml(it.name)}</span>
          <span style="color:#888888;font-size:11px;flex-shrink:0;">${it.isDirectory ? '文件夹' : formatBytes(it.size)}</span>
        </div>
      `).join('');
      stage.innerHTML = `<div class="ql-folder-list">${rows || '<div class="ql-generic-wrap">此文件夹为空</div>'}</div>`;
      return;
    }

    // Fallback: show OS thumbnail if available, else clean vector summary
    const thumb = await api.getThumbnail(file.fullPath, file.mtimeMs, file.category);
    if (state.modalOpen !== 'quicklook' || state.qlIndex !== reqIdx) return;
    if (thumb) {
      stage.innerHTML = `<img class="ql-image" src="${escapeHtml(thumb)}" alt="${escapeHtml(file.name)}" />`;
    } else {
      stage.innerHTML = `
        <div class="ql-generic-wrap">
          ${getCategorySvg(file.category)}
          <div style="font-size:13.5px;color:#e4e4e4;font-weight:500;">${escapeHtml(file.name)}</div>
          <div style="font-size:12px;color:#8a8a8a;">暂不支持此格式的内嵌内容预览，点击右上角「打开」即可调用系统软件查看。</div>
        </div>
      `;
    }
  }

  function openQuickLook(file, list = null) {
    if (!file) return;
    stopInlineMedia();
    const files = Array.isArray(list) && list.length ? list : [file];
    const idx = Math.max(0, files.findIndex(f => (f.fullPath && file.fullPath ? f.fullPath === file.fullPath : f.relPath === file.relPath)));
    state.qlFiles = files;
    state.qlIndex = idx;
    state.modalOpen = 'quicklook';
    quickLookModal.style.display = 'flex';
    api.focusOverlay();
    scheduleSyncHitRects();
    renderQuickLookItem();
  }

  document.getElementById('btnCloseQuickLook')?.addEventListener('click', closeQuickLook);
  quickLookModal?.addEventListener('mousedown', ev => {
    if (ev.target === quickLookModal) closeQuickLook();
  });
  document.getElementById('btnQlPrev')?.addEventListener('click', () => {
    if (state.qlIndex > 0) { state.qlIndex--; renderQuickLookItem(); }
  });
  document.getElementById('btnQlNext')?.addEventListener('click', () => {
    if (state.qlIndex < state.qlFiles.length - 1) { state.qlIndex++; renderQuickLookItem(); }
  });
  document.getElementById('btnQlOpen')?.addEventListener('click', async () => {
    const f = state.qlFiles[state.qlIndex];
    if (f) await api.openFile(f.fullPath);
  });
  document.getElementById('btnQlReveal')?.addEventListener('click', async () => {
    const f = state.qlFiles[state.qlIndex];
    if (f) await api.revealFile(f.fullPath);
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', ev => {
    const typing = ev.target && (ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA' || ev.target.isContentEditable);

    if (ev.key === 'Escape') {
      if (webUI && webUI.hasOpenWebsiteModal()) { webUI.closeWebsiteModal(); return; }
      const iosPop = document.querySelector('.ios-folder-backdrop');
      if (iosPop) { iosPop.remove(); scheduleSyncHitRects(); return; }
      if (state.modalOpen === 'quicklook') { closeQuickLook(); return; }
      if (state.modalOpen === 'settings') { closeSettingsModal(); return; }
      if (state.modalOpen === 'organize') { closeOrganizeModal(); return; }
      if (document.getElementById('nodeTagPickerPop')) { document.getElementById('nodeTagPickerPop').remove(); scheduleSyncHitRects(); return; }
      if (document.getElementById('ctxMenu')) { document.getElementById('ctxMenu').remove(); scheduleSyncHitRects(); return; }
      if (webUI && webUI.handleEscape()) return;
      if (state.selectedRelPaths.size > 1) {
        clearSelection();
        syncCardSelectionUI(document.querySelector('#tagArchiveBrowser .tag-browser-win'));
        return;
      }
      if (state.activeTagId) { closeTagArchiveBrowser(); return; }
      if (!state.settings?.pinned) api.closeOverlay();
      return;
    }

    if (typing) return;

    // Ctrl/Cmd + A -> Select all visible cards in current tag bubble
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'a') {
      if (!state.modalOpen && state.activeTagId && state.visibleFiles.length) {
        ev.preventDefault();
        setSelection(state.visibleFiles.map(f => f.relPath));
        syncCardSelectionUI(document.querySelector('#tagArchiveBrowser .tag-browser-win'));
      }
      return;
    }

    // Apple Finder Spacebar Quick Look toggle!
    if (ev.code === 'Space') {
      if (state.modalOpen === 'quicklook') {
        ev.preventDefault();
        closeQuickLook();
        return;
      }
      if (!state.modalOpen && state.activeTagId === '__search__' && state.globalSearchItems.length) {
        const chosen = state.globalSearchItems[state.globalSearchSelectedIdx] || state.globalSearchItems[0];
        if (chosen && chosen.category !== 'app') {
          ev.preventDefault();
          openQuickLook(chosen, state.globalSearchItems);
        }
        return;
      }
      if (!state.modalOpen && state.visibleFiles.length) {
        const targetRel = state.selectedRelPath || state.hoveredRelPath;
        const chosen = state.visibleFiles.find(f => f.relPath === targetRel) || state.visibleFiles[0];
        if (chosen && chosen.category !== 'app' && !chosen.isAppFolder) {
          ev.preventDefault();
          openQuickLook(chosen, state.visibleFiles);
        }
      }
      return;
    }

    // Left / Right arrow navigation inside Quick Look
    if (state.modalOpen === 'quicklook') {
      if (ev.key === 'ArrowLeft' && state.qlIndex > 0) {
        ev.preventDefault();
        state.qlIndex--;
        renderQuickLookItem();
      } else if (ev.key === 'ArrowRight' && state.qlIndex < state.qlFiles.length - 1) {
        ev.preventDefault();
        state.qlIndex++;
        renderQuickLookItem();
      }
    }
  });

  // Fallback external drop directly onto empty drawer space
  edgeDrawer.addEventListener('dragover', ev => {
    if (state.dragCardRelPath || state.dragCardRelPaths.length) return;
    ev.preventDefault();
    const preferred = state.settings?.dropAction === 'copy' ? 'copy' : 'move';
    ev.dataTransfer.dropEffect = resolveSafeDropEffect(ev.dataTransfer, preferred);
  });
  edgeDrawer.addEventListener('drop', async ev => {
    if (state.dragCardRelPath || state.dragCardRelPaths.length || ev.defaultPrevented) return;
    ev.preventDefault();
    const paths = extractDroppedFilePaths(ev.dataTransfer);
    if (!paths.length) return;
    const forcedMode = isCopyOnlyDragSource(ev.dataTransfer) ? 'copy' : undefined;
    const activeTag = state.activeTagId && !state.activeTagId.startsWith('__') ? state.activeTagId : null;
    const res = await api.ingestFiles(paths, activeTag, forcedMode);
    if (res?.files) {
      state.files = res.files;
      if (res.tags) state.tags = res.tags;
      renderDrawer();
      openTagArchiveBrowser(activeTag || '__all__', true);
    }
    const n = res?.added?.length || 0;
    const errCount = res?.errors?.length || 0;
    if (res?.ok && n > 0) {
      showToast(`已收纳 ${n} 个文件`);
    } else if (n > 0 && errCount > 0) {
      showToast(`已收纳 ${n} 个文件，另有 ${errCount} 项未完成：${res.errors[0]?.error || '请核对原目录'}`);
    } else if (errCount > 0) {
      showToast(res.errors[0]?.error || '未能收纳该文件');
    }
  });

  // Prevent browser default file navigation if dropped outside target
  window.addEventListener('dragover', ev => ev.preventDefault());
  window.addEventListener('drop', ev => ev.preventDefault());

  window.addEventListener('resize', () => {
    if (state.settings) applyEdgeHintCssPos(state.settings.dockEdge, state.settings.edgeHintOffsetRatio);
    if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
    scheduleSyncHitRects();
  });

  const webUI = window.TuckInWebsitesUI
    ? window.TuckInWebsitesUI.createWebsitesController({
        api,
        state,
        t,
        escapeHtml,
        showToast,
        renderDrawer,
        trySidebarHover,
        openTagArchiveBrowser,
        scheduleSyncHitRects,
        closeTagArchiveBrowser,
      })
    : null;

  // ============================================================================
  // IPC Subscriptions & Boot
  // ============================================================================
  async function refreshFiles() {
    const res = await api.listFiles();
    if (res) {
      state.tags = res.tags || state.tags;
      state.files = res.files || [];
      state.linkedFolders = res.linkedFolders || state.linkedFolders;
      state.settings = res.settings || state.settings;
      renderDrawer();
      // Never clobber an open Websites view or in-progress form when unrelated disk files change
      if (state.activeTagId && state.activeTagId !== '__websites__') {
        openTagArchiveBrowser(state.activeTagId, true);
      }
    }
  }

  // Require genuine pointer motion (>=4px) after drawer opens before hover-opening any bubble
  window.addEventListener('mousemove', ev => {
    if (!state.open || state.hasPointerMovedSinceOpen) return;
    if (!state.openPointerOrigin) {
      state.openPointerOrigin = { x: ev.clientX, y: ev.clientY };
      return;
    }
    if (Math.hypot(ev.clientX - state.openPointerOrigin.x, ev.clientY - state.openPointerOrigin.y) < 4) {
      return;
    }
    state.hasPointerMovedSinceOpen = true;
    const pending = state.pendingHoverAction;
    state.pendingHoverAction = null;
    if (state.modalOpen || state.dragTagId || state.inlineEditing) return;
    const under = document.elementFromPoint(ev.clientX, ev.clientY);
    if (pending && pending.el && pending.el.isConnected && under && pending.el.contains(under)) {
      pending.fn();
      return;
    }
    const row = under?.closest?.('.tag-archive-row');
    if (row && row.dataset?.tid) {
      if (!(state.activeTagId === '__search__' && state.searchQuery.trim() && document.activeElement === drawerSearch)) {
        openTagArchiveBrowser(row.dataset.tid, true, row);
      }
      return;
    }
    if (under && searchWrapEl.contains(under)) {
      openSearchIfHasQuery();
    }
  }, { passive: true });

  let idleMemTrimTimer = 0;
  let idleDeepTrimTimer = 0;
  api.onOverlayState(payload => {
    const wasOpen = state.open;
    state.open = !!payload?.open;
    document.body.classList.toggle('overlay-open', state.open);
    if (idleMemTrimTimer) {
      clearTimeout(idleMemTrimTimer);
      idleMemTrimTimer = 0;
    }
    if (idleDeepTrimTimer) {
      clearTimeout(idleDeepTrimTimer);
      idleDeepTrimTimer = 0;
    }
    if (!state.open) {
      state.hasPointerMovedSinceOpen = false;
      state.openPointerOrigin = null;
      state.pendingHoverAction = null;
      if (webUI) webUI.closeWebsiteModal();
      closeTagArchiveBrowser();
      document.getElementById('nodeTagPickerPop')?.remove();
      document.getElementById('ctxMenu')?.remove();
      // Trim thumbnail & preview caches after 8s idle, then deep-clear at 60s so background renderer RAM stays minimal
      idleMemTrimTimer = setTimeout(() => {
        idleMemTrimTimer = 0;
        if (!state.open && !state.modalOpen) {
          trimLruCache(thumbDataCache, 12);
          trimLruCache(cardPreviewCache, 10);
          state.linkedFilesCache.clear();
        }
      }, 8000);
      idleDeepTrimTimer = setTimeout(() => {
        idleDeepTrimTimer = 0;
        if (!state.open && !state.modalOpen) {
          thumbDataCache.clear();
          cardPreviewCache.clear();
          state.linkedFilesCache.clear();
        }
      }, 60000);
    } else {
      if (!wasOpen) {
        // Wait for real pointer movement (>=4px) so stationary cursor during slide-out never auto-pops a bubble
        state.hasPointerMovedSinceOpen = false;
        state.openPointerOrigin = null;
        state.pendingHoverAction = null;
      }
      refreshFiles();
    }
    setTimeout(scheduleSyncHitRects, 60);
    setTimeout(scheduleSyncHitRects, 300);
  });

  api.onOpenModal(modalName => {
    if (modalName === 'settings') openSettingsModal();
    if (modalName === 'organize') openOrganizeModal();
    if (modalName === 'calendar' && state.settings?.enableCalendar !== false) {
      openTagArchiveBrowser('__calendar__', false);
    }
  });

  // ============================================================================
  // Persistent Cross-Volume Move Recovery Banner & Public Desktop Cleanup Modal
  // (Items C, D, E, F: offline-safe, 51+ scrollable, shortcut old-backup recovery, 7-language)
  // ============================================================================
  state.pendingRecoveries = [];
  state.showAllRecoveries = false;

  async function refreshPendingMoveRecoveries() {
    if (typeof api.listPendingMoveRecoveries !== 'function') return;
    try {
      const res = await api.listPendingMoveRecoveries();
      state.pendingRecoveries = Array.isArray(res?.recoveries) ? res.recoveries : [];
      renderPendingRecoveriesBanner();
    } catch {}
  }

  function renderPendingRecoveriesBanner() {
    let banner = document.getElementById('pendingRecoveryBanner');
    const list = Array.isArray(state.pendingRecoveries) ? state.pendingRecoveries : [];
    if (!list.length) {
      state.showAllRecoveries = false;
      if (banner) banner.remove();
      return;
    }
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'pendingRecoveryBanner';
      banner.style.cssText = 'margin:6px 10px 4px;padding:8px 10px;border-radius:10px;border:1px solid rgba(245,158,11,0.45);background:rgba(245,158,11,0.12);color:#fde68a;font-size:11px;line-height:1.45;display:flex;flex-direction:column;gap:6px;';
      const host = edgeDrawer.querySelector('.drawer-search-wrap')?.parentElement || edgeDrawer;
      const anchor = edgeDrawer.querySelector('.drawer-search-wrap');
      if (anchor && anchor.parentElement === host) host.insertBefore(banner, anchor.nextSibling);
      else host.prepend(banner);
    }
    const visibleList = state.showAllRecoveries ? list : list.slice(0, 3);
    const itemsHtml = visibleList.map(r => {
      const stState = r.statusState || (r.committed ? 'cleanup-pending' : (r.reachability === 'offline' || !r.stagingExists ? 'offline' : (r.canCommitDirectly ? 'ready-commit' : 'partial')));
      const isOffline = stState === 'offline';
      const isShortcut = r.kind === 'shortcut-replace';
      const hasUniqueOnly = !isOffline && Array.isArray(r.onlyInStaging) && r.onlyInStaging.length > 0;
      const hasVerifiedStg = !isOffline && !hasUniqueOnly && Array.isArray(r.verifiedInStaging) && r.verifiedInStaging.length > 0;
      const uniq = hasUniqueOnly
        ? `<div>${escapeHtml(t('mvMigLabelOnlyStaging'))}: ${escapeHtml(r.onlyInStaging.slice(0, 4).join(', '))}</div>`
        : hasVerifiedStg
          ? `<div>${escapeHtml(t('mvMigLabelVerifiedStaging'))}: ${escapeHtml(r.verifiedInStaging.slice(0, 4).join(', '))}</div>`
          : '';

      let statusNote = '';
      if (stState === 'cleanup-pending') {
        statusNote = `<div data-rec-status="cleanup-pending" style="opacity:0.95;color:#fde68a;">${escapeHtml(t('mvRecCleanupPending'))}</div>`;
      } else if (stState === 'offline') {
        statusNote = `<div data-rec-status="offline" style="opacity:0.95;color:#fca5a5;">${escapeHtml(t('mvRecOffline'))}</div>`;
      } else if (stState === 'quarantine-offline') {
        statusNote = `<div data-rec-status="quarantine-offline" style="opacity:0.95;color:#fca5a5;">${escapeHtml(t('mvRecQuarantineOffline'))}</div>`;
      } else if (stState === 'corrupted') {
        statusNote = `<div data-rec-status="corrupted" style="opacity:0.95;color:#fca5a5;">${escapeHtml(t('mvRecCorrupted'))}</div>`;
      } else if (stState === 'target-occupied') {
        statusNote = `<div data-rec-status="target-occupied" style="opacity:0.95;color:#fca5a5;">${escapeHtml(t('mvRecTargetOccupied'))}</div>`;
      } else if (stState === 'quarantine-conflict') {
        statusNote = `<div data-rec-status="quarantine-conflict" style="opacity:0.95;color:#fca5a5;">${escapeHtml(t('mvRecQuarantineConflict'))}</div>`;
      } else if (stState === 'quarantine-blocked') {
        statusNote = `<div data-rec-status="quarantine-blocked" style="opacity:0.95;color:#fde68a;">${escapeHtml(t('mvRecQuarantineBlocked'))}</div>`;
      } else if (!isShortcut && stState === 'ready-commit' && r.canCommitDirectly === true) {
        statusNote = `<div data-rec-status="ready" style="opacity:0.95;">${escapeHtml(t('mvRecReadyCommit'))}</div>`;
      } else if (stState === 'unverified' || (!isShortcut && !r.sourceExists)) {
        statusNote = `<div data-rec-status="unverified" style="opacity:0.95;color:#fca5a5;">${escapeHtml(t('mvRecUnverified'))}</div>`;
      }

      const shortcutPathsHtml = isShortcut
        ? `${r.oldBackupPath ? `<div style="opacity:0.85;word-break:break-all;">${escapeHtml(t('mvRecOldBackupLabel'))}: ${escapeHtml(r.oldBackupPath)}</div>` : ''}
           ${r.newStagingPath ? `<div style="opacity:0.85;word-break:break-all;">${escapeHtml(t('mvRecNewStagingLabel'))}: ${escapeHtml(r.newStagingPath)}</div>` : ''}`
        : `${r.stagingDir ? `<div style="opacity:0.85;word-break:break-all;">${escapeHtml(t('mvMigLabelStaging'))}: ${escapeHtml(r.stagingDir)}</div>` : ''}`;

      const openQBtn = r.quarantineDir && r.quarantineExists
        ? `<button type="button" class="btn-soft web-mini-btn" data-rec-act="open-q" data-rec-id="${escapeHtml(r.opId)}">${escapeHtml(t('mvRecOpenQuarantine'))}</button>`
        : '';

      const unsafeRetryStates = new Set(['quarantine-conflict', 'corrupted', 'unverified', 'cleanup-pending']);
      const actionButtons = isShortcut
        ? `${stState !== 'cleanup-pending' && r.canRestoreOld === true ? `<button type="button" class="btn-hi web-mini-btn" data-rec-act="restore-old" data-rec-id="${escapeHtml(r.opId)}">${escapeHtml(t('mvRecRestoreOldBtn'))}</button>` : ''}
           ${stState !== 'cleanup-pending' && r.canCommitDirectly === true ? `<button type="button" class="btn-hi web-mini-btn" data-rec-act="retry" data-rec-id="${escapeHtml(r.opId)}">${escapeHtml(t('mvRecCommitNewBtn'))}</button>` : ''}`
        : `${!isOffline && r.stagingDir && r.stagingExists ? `<button type="button" class="btn-soft web-mini-btn" data-rec-act="open-stg" data-rec-id="${escapeHtml(r.opId)}">${escapeHtml(t('mvRecOpenStaging'))}</button>` : ''}
           ${openQBtn}
           ${!unsafeRetryStates.has(stState) ? `<button type="button" class="btn-hi web-mini-btn" data-rec-act="retry" data-rec-id="${escapeHtml(r.opId)}">${escapeHtml(t('mvRecRetry'))}</button>` : ''}`;

      return `
        <div data-rec-opid="${escapeHtml(r.opId)}" style="border-top:1px solid rgba(245,158,11,0.22);padding-top:5px;display:flex;flex-direction:column;gap:3px;">
          <div style="font-weight:600;word-break:break-all;">${escapeHtml(r.name || baseNameOfPath(r.sourceDir || r.stagingDir || r.quarantineDir))}</div>
          <div style="opacity:0.85;word-break:break-all;">${escapeHtml(t('mvMigLabelOldDir'))}: ${escapeHtml(r.sourceDir || '-')}</div>
          ${shortcutPathsHtml}
          ${uniq}${statusNote}
          <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:3px;">
            ${r.sourceExists ? `<button type="button" class="btn-soft web-mini-btn" data-rec-act="open-src" data-rec-id="${escapeHtml(r.opId)}">${escapeHtml(t('mvRecOpenSource'))}</button>` : ''}
            ${actionButtons}
            <button type="button" class="btn-soft web-mini-btn" data-rec-act="dismiss" data-rec-id="${escapeHtml(r.opId)}">${escapeHtml(t('mvRecDismiss'))}</button>
          </div>
        </div>
      `;
    }).join('');

    const toggleHtml = list.length > 3
      ? `<button type="button" id="btnToggleAllRecoveries" class="btn-soft web-mini-btn" style="align-self:flex-start;">${escapeHtml(state.showAllRecoveries ? t('mvRecShowLessBtn') : t('mvRecShowAllBtn', { count: list.length }))}</button>`
      : '';

    banner.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
        <div style="font-weight:600;">${escapeHtml(tm('mvRecBannerTitle', { count: list.length }))}</div>
      </div>
      <div id="pendingRecoveryListWrap" style="${state.showAllRecoveries ? 'max-height:260px;overflow-y:auto;padding-right:2px;' : ''}display:flex;flex-direction:column;gap:4px;">
        ${itemsHtml}
      </div>
      ${toggleHtml}
    `;

    banner.querySelector('#btnToggleAllRecoveries')?.addEventListener('click', () => {
      state.showAllRecoveries = !state.showAllRecoveries;
      renderPendingRecoveriesBanner();
    });

    banner.querySelectorAll('[data-rec-act]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.recAct;
        const opId = btn.dataset.recId;
        const rec = state.pendingRecoveries.find(x => x.opId === opId);
        if (!rec) return;
        if (act === 'open-src' && rec.sourceDir) {
          await api.revealFile(rec.sourceDir);
        } else if (act === 'open-stg' && rec.stagingDir) {
          await api.openFile(rec.stagingDir);
        } else if (act === 'open-q' && rec.quarantineDir) {
          await api.openFile(rec.quarantineDir);
        } else if (act === 'retry' || act === 'restore-old') {
          const mode = act === 'restore-old' ? 'restore-old' : 'commit-new';
          const res = await api.retryPendingMoveRecovery(opId, mode);
          if (res?.files) state.files = res.files;
          if (res?.tags) state.tags = res.tags;
          state.pendingRecoveries = Array.isArray(res?.recoveries) ? res.recoveries : [];
          renderDrawer();
          renderPendingRecoveriesBanner();
          if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
          if (res?.ok) {
            showToast(mode === 'restore-old' ? t('mvRecRestoreOldOk') : t('mvRecRetryOk'));
          } else {
            showToast(tRecErr(res?.errorCode));
          }
        } else if (act === 'dismiss') {
          const res = await api.dismissPendingMoveRecovery(opId);
          state.pendingRecoveries = Array.isArray(res?.recoveries) ? res.recoveries : [];
          renderPendingRecoveriesBanner();
        }
      });
    });
    scheduleSyncHitRects();
  }

  function openPublicDesktopCleanupConfirmModal(pendingItems, totalMovedCount) {
    document.getElementById('pubCleanupConfirmModal')?.remove();
    const items = Array.isArray(pendingItems) ? pendingItems : [];
    if (!items.length) return;
    state.modalOpen = 'public-cleanup';
    const backdrop = document.createElement('div');
    backdrop.id = 'pubCleanupConfirmModal';
    backdrop.className = 'modal-backdrop';
    const listHtml = items.slice(0, 12).map(it => `<div style="padding:3px 0;font-size:12px;opacity:0.9;word-break:break-all;">• ${escapeHtml(it.name || baseNameOfPath(it.fullPath))}</div>`).join('');
    backdrop.innerHTML = `
      <div class="modal-card" style="max-width:440px;">
        <div class="modal-head">
          <div class="modal-title">${escapeHtml(t('mvPubConfirmTitle'))}</div>
          <button type="button" id="btnPubCleanClose" class="icon-btn">✕</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:8px;">
          <div style="font-size:12.5px;line-height:1.5;">${escapeHtml(tm('mvPubConfirmMsg', { count: items.length }))}</div>
          <div style="max-height:160px;overflow:auto;padding:8px 10px;border-radius:8px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);">${listHtml}</div>
        </div>
        <div class="modal-foot">
          <span></span>
          <div style="display:flex;gap:8px;">
            <button type="button" id="btnPubCleanKeep" class="btn-soft">${escapeHtml(t('mvPubConfirmBtnKeep'))}</button>
            <button type="button" id="btnPubCleanRemove" class="btn-hi">${escapeHtml(t('mvPubConfirmBtnRemove'))}</button>
          </div>
        </div>
      </div>
    `;
    const close = () => {
      backdrop.remove();
      if (state.modalOpen === 'public-cleanup') state.modalOpen = null;
      scheduleSyncHitRects();
    };
    document.body.appendChild(backdrop);
    scheduleSyncHitRects();

    backdrop.querySelector('#btnPubCleanClose').addEventListener('click', () => {
      close();
      showToast(tm('mvPubUacCanceled', { count: totalMovedCount, remain: items.length }));
    });
    backdrop.querySelector('#btnPubCleanKeep').addEventListener('click', () => {
      close();
      showToast(tm('mvPubUacCanceled', { count: totalMovedCount, remain: items.length }));
    });
    backdrop.querySelector('#btnPubCleanRemove').addEventListener('click', async () => {
      close();
      const res = await api.confirmPublicDesktopCleanup(items);
      if (res?.files) state.files = res.files;
      if (res?.tags) state.tags = res.tags;
      renderDrawer();
      const removedCount = Number(res?.removedCount) || 0;
      const missingCount = Array.isArray(res?.missingPaths) ? res.missingPaths.length : 0;
      const skippedAll = Array.isArray(res?.skippedChanged) ? res.skippedChanged : [];
      const reparseCount = skippedAll.filter(x => x && x.reason === 'reparse-point-skipped').length;
      const changedCount = skippedAll.length - reparseCount;
      const failedCount = Array.isArray(res?.failedPaths) ? res.failedPaths.length : 0;
      const canceled = !!res?.canceled;
      if (reparseCount > 0 && removedCount === 0 && missingCount === 0 && changedCount === 0 && failedCount === 0 && !canceled) {
        showToast(t('mvPubSkippedReparse', { count: reparseCount }));
      } else {
        const baseMsg = tPubResult({
          organizedCount: totalMovedCount,
          removedCount,
          missingCount,
          changedCount,
          failedCount,
          canceled,
        });
        if (reparseCount > 0) {
          const lang = getLang();
          const sep = (lang === 'zh-CN' || lang === 'zh-TW' || lang === 'ja') ? '；' : '; ';
          showToast(`${baseMsg}${sep}${t('mvPubSkippedReparse', { count: reparseCount })}`);
        } else {
          showToast(baseMsg);
        }
      }
    });
  }

  api.onFilesChanged(() => {
    refreshFiles();
    refreshPendingMoveRecoveries();
  });

  api.onSettingsUpdated(nextSettings => {
    const prevEdge = state.settings?.dockEdge;
    state.settings = nextSettings;
    applyLanguageUI();
    if (prevEdge && nextSettings?.dockEdge && prevEdge !== nextSettings.dockEdge) {
      closeTagArchiveBrowser();
    }
    renderDrawer();
    if (state.activeTagId) openTagArchiveBrowser(state.activeTagId, true);
    if (state.modalOpen === 'settings') populateSettingsUI();
    scheduleSyncHitRects();
  });

  api.onDragGhost(active => {
    document.body.classList.toggle('drag-ghost', !!active);
  });

  api.onDragEnded(() => {
    // Small delay so any in-app drop handler finishes reading state.dragCardRelPath first
    setTimeout(() => {
      state.dragCardRelPath = null;
      state.dragCardRelPaths = [];
      state.dragCardFullPaths = [];
      state.dragCardFromLinkId = null;
      document.querySelectorAll('.tag-node-card').forEach(c => c.classList.remove('dragging', 'drag-over', 'drag-insert-left', 'drag-insert-right', 'drag-merge-target'));
      document.querySelectorAll('.tag-archive-row').forEach(r => r.classList.remove('drop-target'));
    }, 120);
  });

  api.onDesktopAutoIngested(info => {
    if (info?.fileName && state.open) {
      showToast(`已自动收纳「${info.fileName}」→「${info.tagName || '未归类'}」`);
    }
  });

  api.onCalendarUpdated(todos => {
    if (todos && typeof todos === 'object') {
      state.calendarTodos = todos;
      renderDrawer();
      if (state.activeTagId === '__calendar__') {
        const winEl = document.querySelector('#tagArchiveBrowser .tag-browser-win');
        if (winEl) renderCalendarBubbleContent(winEl);
      }
    }
  });

  api.onWebsitesUpdated?.(nextWebState => {
    if (webUI && nextWebState) {
      webUI.applyStoreState(nextWebState);
    }
  });

  api.onSearchStatus(st => {
    if (!st) return;
    const prevCount = state.globalSearchStatus?.totalCount || 0;
    state.globalSearchStatus = st;
    if (state.activeTagId === '__search__') {
      const idxEl = document.querySelector('#gsIndexStatus');
      if (idxEl) idxEl.innerHTML = formatSearchIndexStatusText(st);
      // If user is actively searching while index is still growing, live-refresh results!
      if (state.searchQuery.trim() && (st.totalCount > prevCount || !st.indexing)) {
        runGlobalSearchNow();
      }
    }
  });

  async function boot() {
    const data = await api.init();
    const ver = data.appVersion || '1.0';
    const dVerEl = document.getElementById('drawerVersion');
    const sVerEl = document.getElementById('settingsVersion');
    if (dVerEl) dVerEl.textContent = `v${ver}`;
    if (sVerEl) sVerEl.textContent = `Tuck In v${ver}`;
    // In Microsoft Store AppX builds, keep Settings compliant by hiding third-party donation button
    if (data.isWindowsStore) {
      const afBtn = document.getElementById('btnOpenAfdian');
      if (afBtn) afBtn.style.display = 'none';
    }
    state.settings = data.settings;
    state.tags = data.tags || [];
    state.files = data.files || [];
    state.linkedFolders = data.linkedFolders || [];
    state.calendarTodos = data.calendarTodos || {};
    state.websites = data.websites || { folders: [], items: [], totalCount: 0 };
    try { state.globalSearchStatus = await api.getSearchStatus(); } catch {}
    state.open = !!data.open;
    document.body.classList.toggle('overlay-open', state.open);
    applyLanguageUI();
    renderDrawer();
    refreshPendingMoveRecoveries();
    setTimeout(scheduleSyncHitRects, 80);
    setTimeout(scheduleSyncHitRects, 320);
  }

  boot();
})();
