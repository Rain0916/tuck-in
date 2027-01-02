'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('deskTag', {
  platform: process.platform,

  init: () => ipcRenderer.invoke('app:init'),
  listFiles: () => ipcRenderer.invoke('files:list'),

  updateSettings: patch => ipcRenderer.invoke('settings:update', patch),
  pickStorageDir: () => ipcRenderer.invoke('settings:pick-dir'),
  exportConfigBackup: () => ipcRenderer.invoke('config:export'),
  importConfigBackup: () => ipcRenderer.invoke('config:import'),

  pickAndAddLinkedFolder: () => ipcRenderer.invoke('links:pick-and-add'),
  listLinkedFolderFiles: (linkId, subRel = '') => ipcRenderer.invoke('links:list-files', { linkId, subRel }),
  renameLinkedFolder: (linkId, name) => ipcRenderer.invoke('links:rename', { linkId, name }),
  removeLinkedFolder: linkId => ipcRenderer.invoke('links:remove', { linkId }),
  ingestIntoLinkedFolder: (linkId, subRel, filePaths, mode) =>
    ipcRenderer.invoke('links:ingest', { linkId, subRel, filePaths, mode }),
  renameLinkedFile: (linkId, relPath, newName) =>
    ipcRenderer.invoke('links:rename-file', { linkId, relPath, newName }),

  listCalendarTodos: () => ipcRenderer.invoke('calendar:list'),
  addCalendarTodo: (dateStr, text, remindTime = '') =>
    ipcRenderer.invoke('calendar:add', { dateStr, text, remindTime }),
  toggleCalendarTodo: (dateStr, todoId) =>
    ipcRenderer.invoke('calendar:toggle', { dateStr, todoId }),
  updateCalendarTodo: (dateStr, todoId, patch) =>
    ipcRenderer.invoke('calendar:update', { dateStr, todoId, patch }),
  deleteCalendarTodo: (dateStr, todoId) =>
    ipcRenderer.invoke('calendar:delete', { dateStr, todoId }),
  testCalendarReminder: () => ipcRenderer.invoke('calendar:test-reminder'),

  listWebsites: () => ipcRenderer.invoke('websites:list'),
  reloadWebsites: () => ipcRenderer.invoke('websites:reload'),
  createWebsiteFolder: name => ipcRenderer.invoke('websites:create-folder', { name }),
  renameWebsiteFolder: (folderId, name) => ipcRenderer.invoke('websites:rename-folder', { folderId, name }),
  deleteWebsiteFolder: (folderId, migrateToFolderId = null, uncategorizedLabel = '未分类') =>
    ipcRenderer.invoke('websites:delete-folder', { folderId, migrateToFolderId, uncategorizedLabel }),
  reorderWebsiteFolders: orderedIds => ipcRenderer.invoke('websites:reorder-folders', { orderedIds }),
  saveWebsiteItem: payload => ipcRenderer.invoke('websites:save-item', payload),
  deleteWebsiteItem: itemId => ipcRenderer.invoke('websites:delete-item', { itemId }),
  moveWebsiteItem: (itemId, targetFolderId, targetIndex = -1) =>
    ipcRenderer.invoke('websites:move-item', { itemId, targetFolderId, targetIndex }),
  reorderWebsiteItems: (folderId, orderedIds) =>
    ipcRenderer.invoke('websites:reorder-items', { folderId, orderedIds }),
  fetchWebsiteMeta: url => ipcRenderer.invoke('websites:fetch-meta', { url }),
  pickWebsiteIcon: () => ipcRenderer.invoke('websites:pick-icon'),
  openWebsite: itemId => ipcRenderer.invoke('websites:open', { itemId }),
  copyWebsiteUrl: itemId => ipcRenderer.invoke('websites:copy-url', { itemId }),
  getWebsiteIconUrl: iconKey =>
    iconKey ? `desktag-media://vault/webicon?key=${encodeURIComponent(String(iconKey))}` : '',

  globalSearch: (query, filter = 'all', limit = 100) =>
    ipcRenderer.invoke('search:query', { query, filter, limit }),
  warmupSearchIndex: () => ipcRenderer.invoke('search:warmup'),
  getSearchStatus: () => ipcRenderer.invoke('search:status'),
  rebuildSearchIndex: () => ipcRenderer.invoke('search:reindex'),

  addCustomTag: (color, name, extensions = []) =>
    ipcRenderer.invoke('tags:add-custom', { color, name, extensions }),
  setTagExtensions: (tagId, extensions) =>
    ipcRenderer.invoke('tags:set-extensions', { tagId, extensions }),
  resetTagExtensions: tagId =>
    ipcRenderer.invoke('tags:reset-extensions', { tagId }),
  renameTag: (tagId, name) => ipcRenderer.invoke('tags:rename', { tagId, name }),
  deleteCustomTag: tagId => ipcRenderer.invoke('tags:delete-custom', { tagId }),
  saveTagOrder: (tagId, order) => ipcRenderer.invoke('tags:save-order', { tagId, order }),
  reorderTags: orderedIds => ipcRenderer.invoke('tags:reorder', { orderedIds }),

  mergeAppsIntoFolder: (sourceRelPath, targetRelPath, folderName) =>
    ipcRenderer.invoke('apps:merge-folder', { sourceRelPath, targetRelPath, folderName }),
  mergeAppsIntoFolderBatch: (sourceRelPaths, targetRelPath, folderName) =>
    ipcRenderer.invoke('apps:merge-folder-batch', { sourceRelPaths, targetRelPath, folderName }),
  removeItemFromAppFolder: childRelPath =>
    ipcRenderer.invoke('apps:remove-from-folder', { childRelPath }),
  ungroupAppFolder: folderRelPath =>
    ipcRenderer.invoke('apps:ungroup-folder', { folderRelPath }),

  assignFileTag: (relPath, tagId) => ipcRenderer.invoke('files:assign-tag', { relPath, tagId }),
  assignFilesTag: (relPaths, tagId) => ipcRenderer.invoke('files:assign-tag-batch', { relPaths, tagId }),
  ingestFiles: (filePaths, tagId, mode) => ipcRenderer.invoke('files:ingest', { filePaths, tagId, mode }),
  pickAndImportFiles: tagId => ipcRenderer.invoke('files:pick-and-import', { tagId }),
  renameFile: (relPath, newName) => ipcRenderer.invoke('files:rename', { relPath, newName }),
  restoreFileToOrigin: relPath => ipcRenderer.invoke('files:restore-origin', { relPath }),
  restoreFilesToOriginBatch: relPaths => ipcRenderer.invoke('files:restore-origin-batch', { relPaths }),
  openFile: fullPath => ipcRenderer.invoke('files:open', { fullPath }),
  revealFile: fullPath => ipcRenderer.invoke('files:reveal', { fullPath }),
  openStorageDir: () => ipcRenderer.invoke('files:open-storage-dir'),
  openExternal: url => ipcRenderer.invoke('app:open-external', url),
  trashFile: fullPath => ipcRenderer.invoke('files:trash', { fullPath }),
  trashFilesBatch: fullPaths => ipcRenderer.invoke('files:trash-batch', { fullPaths }),
  copyPath: fullPath => ipcRenderer.invoke('files:copy-path', { fullPath }),

  scanDesktop: () => ipcRenderer.invoke('desktop:scan'),
  organizeDesktop: payload => ipcRenderer.invoke('desktop:organize', payload),
  confirmPublicDesktopCleanup: items => ipcRenderer.invoke('desktop:confirm-public-cleanup', { items }),
  listPendingMoveRecoveries: () => ipcRenderer.invoke('files:list-pending-recoveries'),
  retryPendingMoveRecovery: (opId, mode = 'commit-new') => ipcRenderer.invoke('files:retry-pending-recovery', { opId, mode }),
  dismissPendingMoveRecovery: opId => ipcRenderer.invoke('files:dismiss-pending-recovery', { opId }),

  getThumbnail: (fullPath, mtimeMs, category) =>
    ipcRenderer.invoke('files:thumbnail', { fullPath, mtimeMs, category }),

  getCardPreview: (fullPath, isDirectory) =>
    ipcRenderer.invoke('files:card-preview', { fullPath, isDirectory }),

  getQuickLook: (fullPath, isDirectory) =>
    ipcRenderer.invoke('files:quicklook', { fullPath, isDirectory }),

  getMediaUrl: (relPath, mtimeMs = 0, linkId = null) => {
    const base = `desktag-media://vault/file?rel=${encodeURIComponent(String(relPath || ''))}&v=${encodeURIComponent(String(mtimeMs || 0))}`;
    return linkId ? `${base}&linkId=${encodeURIComponent(String(linkId))}` : base;
  },

  getAbsMediaUrl: (fullPath, mtimeMs = 0) =>
    `desktag-media://vault/file?abs=${encodeURIComponent(String(fullPath || ''))}&v=${encodeURIComponent(String(mtimeMs || 0))}`,

  startDrag: (fullPathOrPaths, opts = {}) => {
    const isArr = Array.isArray(fullPathOrPaths);
    ipcRenderer.send('files:start-drag', {
      fullPath: isArr ? fullPathOrPaths[0] : fullPathOrPaths,
      fullPaths: isArr ? fullPathOrPaths : (fullPathOrPaths ? [fullPathOrPaths] : []),
      hideWhileDragging: !!opts.hideWhileDragging,
    });
  },

  getPathForFile: file => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        return webUtils.getPathForFile(file) || '';
      }
    } catch {}
    return file && typeof file.path === 'string' ? file.path : '';
  },

  setHitRects: (rects, lockOpen = false, hasModal = false) => {
    ipcRenderer.send('overlay:set-hit-rects', { rects, lockOpen, hasModal });
  },
  closeOverlay: () => ipcRenderer.send('overlay:close'),
  focusOverlay: () => ipcRenderer.send('overlay:focus'),
  startEdgeHintDrag: () => ipcRenderer.send('edge-hint:drag-start'),
  endEdgeHintDrag: () => ipcRenderer.send('edge-hint:drag-end'),
  cancelEdgeHintDrag: () => ipcRenderer.send('edge-hint:drag-cancel'),

  onEdgeHintDragging: cb => {
    const handler = (_ev, data) => cb(data);
    ipcRenderer.on('edge-hint:dragging', handler);
    return () => ipcRenderer.removeListener('edge-hint:dragging', handler);
  },
  onOverlayState: cb => {
    const handler = (_ev, data) => cb(data);
    ipcRenderer.on('overlay:state', handler);
    return () => ipcRenderer.removeListener('overlay:state', handler);
  },
  onOpenModal: cb => {
    const handler = (_ev, modalName) => cb(modalName);
    ipcRenderer.on('overlay:open-modal', handler);
    return () => ipcRenderer.removeListener('overlay:open-modal', handler);
  },
  onFilesChanged: cb => {
    const handler = (_ev, data) => cb(data);
    ipcRenderer.on('files:changed', handler);
    return () => ipcRenderer.removeListener('files:changed', handler);
  },
  onSettingsUpdated: cb => {
    const handler = (_ev, settings) => cb(settings);
    ipcRenderer.on('settings:updated', handler);
    return () => ipcRenderer.removeListener('settings:updated', handler);
  },
  onDragEnded: cb => {
    const handler = (_ev, data) => cb(data);
    ipcRenderer.on('files:drag-ended', handler);
    return () => ipcRenderer.removeListener('files:drag-ended', handler);
  },
  onDragGhost: cb => {
    const handler = (_ev, active) => cb(!!active);
    ipcRenderer.on('overlay:drag-ghost', handler);
    return () => ipcRenderer.removeListener('overlay:drag-ghost', handler);
  },
  onDesktopAutoIngested: cb => {
    const handler = (_ev, info) => cb(info);
    ipcRenderer.on('desktop:auto-ingested', handler);
    return () => ipcRenderer.removeListener('desktop:auto-ingested', handler);
  },
  onCalendarUpdated: cb => {
    const handler = (_ev, todos) => cb(todos);
    ipcRenderer.on('calendar:updated', handler);
    return () => ipcRenderer.removeListener('calendar:updated', handler);
  },
  onWebsitesUpdated: cb => {
    const handler = (_ev, data) => cb(data);
    ipcRenderer.on('websites:updated', handler);
    return () => ipcRenderer.removeListener('websites:updated', handler);
  },
  onSearchStatus: cb => {
    const handler = (_ev, status) => cb(status);
    ipcRenderer.on('search:status', handler);
    return () => ipcRenderer.removeListener('search:status', handler);
  },
});
