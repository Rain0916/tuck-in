'use strict';

(() => {
  const UNCATEGORIZED_ID = 'wf_uncategorized';

  const MONOGRAM_PALETTE = [
    ['#3b82f6', '#1d4ed8'],
    ['#8b5cf6', '#6d28d9'],
    ['#10b981', '#047857'],
    ['#f59e0b', '#b45309'],
    ['#ec4899', '#be185d'],
    ['#06b6d4', '#0e7490'],
    ['#f97316', '#c2410c'],
    ['#6366f1', '#4338ca'],
  ];

  function hashStr(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function extractHostDisplay(rawUrl) {
    try {
      const u = new URL(rawUrl);
      return u.hostname.replace(/^www\./i, '');
    } catch {
      return String(rawUrl || '').trim();
    }
  }

  function getMonogramMeta(title, url) {
    const cleanTitle = String(title || '').trim();
    const host = extractHostDisplay(url);
    const seed = host || cleanTitle || 'web';
    const [c1, c2] = MONOGRAM_PALETTE[hashStr(seed) % MONOGRAM_PALETTE.length];
    const ch = (cleanTitle || host || 'W').charAt(0).toUpperCase();
    return { ch, c1, c2, host };
  }

  function clientPreviewNormalizeUrl(rawInput) {
    const raw = String(rawInput || '').trim();
    if (!raw) return { ok: false, errorCode: 'WEB_URL_EMPTY' };
    if (/[\r\n\0]/.test(raw)) return { ok: false, errorCode: 'WEB_URL_INVALID' };
    if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('/')) {
      return { ok: false, errorCode: 'WEB_URL_LOCAL_PATH' };
    }
    let candidate = raw;
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
    if (hasScheme) {
      const scheme = raw.slice(0, raw.indexOf(':')).toLowerCase();
      const afterColon = raw.slice(raw.indexOf(':') + 1);
      const looksLikeHostPort = !afterColon.startsWith('//') && /^\d{1,5}(\/|\?|#|$)/.test(afterColon) && (scheme === 'localhost' || raw.slice(0, raw.indexOf(':')).includes('.'));
      if (looksLikeHostPort) {
        candidate = 'https://' + raw;
      } else if (scheme !== 'http' && scheme !== 'https') {
        return { ok: false, errorCode: 'WEB_URL_BAD_SCHEME' };
      }
    } else {
      if (/\s/.test(raw)) return { ok: false, errorCode: 'WEB_URL_HAS_SPACES' };
      const hostPart = raw.split(/[/?#]/)[0];
      if (!hostPart || (!hostPart.includes('.') && hostPart.toLowerCase() !== 'localhost' && !hostPart.startsWith('['))) {
        return { ok: false, errorCode: 'WEB_URL_INVALID' };
      }
      candidate = 'https://' + raw;
    }
    try {
      const u = new URL(candidate);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { ok: false, errorCode: 'WEB_URL_BAD_SCHEME' };
      }
      if (u.username || u.password) {
        return { ok: false, errorCode: 'WEB_URL_HAS_CREDENTIALS' };
      }
      if (!u.hostname || (!u.hostname.includes('.') && u.hostname.toLowerCase() !== 'localhost' && !u.hostname.startsWith('['))) {
        return { ok: false, errorCode: 'WEB_URL_BAD_HOST' };
      }
      return { ok: true, url: u.href, autoPrefixed: !hasScheme, host: u.hostname };
    } catch {
      return { ok: false, errorCode: 'WEB_URL_INVALID' };
    }
  }

  function clientCanonicalUrlKey(rawUrl) {
    const norm = clientPreviewNormalizeUrl(rawUrl);
    if (!norm.ok) return String(rawUrl || '').trim().toLowerCase();
    try {
      const u = new URL(norm.url);
      const proto = u.protocol.toLowerCase();
      const host = u.hostname.toLowerCase();
      let port = u.port;
      if ((proto === 'http:' && port === '80') || (proto === 'https:' && port === '443')) port = '';
      const pathPart = u.pathname || '/';
      return `${proto}//${host}${port ? ':' + port : ''}${pathPart}${u.search}${u.hash}`;
    } catch {
      return norm.url.toLowerCase();
    }
  }

  /**
   * Extract a single dropped browser web URL while strictly rejecting local files / mixed payloads.
   */
  function extractDroppedWebUrl(dt) {
    if (!dt) return { kind: 'none' };
    if (dt.files && dt.files.length > 0) return { kind: 'local-files' };

    const uriListRaw = (() => { try { return dt.getData('text/uri-list') || ''; } catch { return ''; } })();
    if (uriListRaw.trim()) {
      const lines = uriListRaw.split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
      if (lines.some(l => /^file:/i.test(l))) return { kind: 'local-files' };
      if (lines.length === 1) {
        const norm = clientPreviewNormalizeUrl(lines[0]);
        if (norm.ok && !norm.autoPrefixed) return { kind: 'url', url: norm.url };
      }
      return { kind: 'unsupported' };
    }

    const plainRaw = (() => { try { return dt.getData('text/plain') || ''; } catch { return ''; } })();
    if (plainRaw.trim()) {
      const lines = plainRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      if (lines.length === 1) {
        const line = lines[0];
        if (/^[a-zA-Z]:[\\/]/.test(line) || line.startsWith('\\\\') || /^file:/i.test(line)) {
          return { kind: 'local-files' };
        }
        const norm = clientPreviewNormalizeUrl(line);
        if (norm.ok && !norm.autoPrefixed) return { kind: 'url', url: norm.url };
      }
    }

    const types = Array.from(dt.types || []);
    if (types.includes('Files')) return { kind: 'local-files' };
    return { kind: 'unsupported' };
  }

  function createWebsitesController(ctx) {
    const { api, state, t, escapeHtml, showToast, renderDrawer, scheduleSyncHitRects, closeTagArchiveBrowser } = ctx;

    let draggingFolderId = null;
    let draggingItemId = null;
    let justDraggedAt = 0;
    let lastOpenedKey = '';
    let lastOpenedAt = 0;
    let highlightItemId = '';
    let savedScrollTop = 0;
    let activeModalCleanup = null;

    function formatCount(n) {
      const num = Number(n) || 0;
      return t(num === 1 ? 'webCountOne' : 'webCountMany', { count: num });
    }

    function formatWebError(res, fallbackKey = 'webErrActionFailed') {
      const code = res && typeof res === 'object' ? res.errorCode : (typeof res === 'string' ? res : '');
      switch (code) {
        case 'WEB_URL_EMPTY': return t('webErrUrlEmpty');
        case 'WEB_URL_INVALID': return t('webErrUrlInvalid');
        case 'WEB_URL_LOCAL_PATH': return t('webErrUrlLocalPath');
        case 'WEB_URL_BAD_SCHEME': return t('webErrUrlBadScheme');
        case 'WEB_URL_HAS_SPACES': return t('webErrUrlSpaces');
        case 'WEB_URL_HAS_CREDENTIALS': return t('webErrUrlCreds');
        case 'WEB_URL_BAD_HOST': return t('webErrUrlBadHost');
        case 'WEB_FOLDER_NAME_EMPTY': return t('webErrFolderEmpty');
        case 'WEB_FOLDER_EXISTS': return t('webErrFolderExists', { name: res?.folderName || '' });
        case 'WEB_FOLDER_NOT_FOUND': return t('webErrFolderNotFound');
        case 'WEB_TARGET_FOLDER_NOT_FOUND': return t('webErrTargetNotFound');
        case 'WEB_MIGRATE_REQUIRED': return t('webErrMigrateRequired');
        case 'WEB_MIGRATE_SAME_FOLDER': return t('webErrMigrateSame');
        case 'WEB_MIGRATE_CONFLICT': {
          const scope = res?.conflictScope || 'target';
          const targetCount = Number(res?.targetConflictCount) || (scope === 'target' ? (Number(res?.conflictCount) || 1) : 0);
          const sourceCount = Number(res?.sourceDuplicateCount) || (scope === 'source' ? (Number(res?.conflictCount) || 1) : 0);
          if (scope === 'source') {
            return t('webErrMigrateConflictSource', { count: sourceCount });
          }
          if (scope === 'mixed') {
            const targetPart = t(targetCount === 1 ? 'webMixedTargetOne' : 'webMixedTargetMany', { count: targetCount });
            const sourcePart = t(sourceCount === 1 ? 'webMixedSourceOne' : 'webMixedSourceMany', { count: sourceCount });
            return t('webErrMigrateConflictMixed', {
              folder: res?.targetFolderName || '',
              targetPart,
              sourcePart,
            });
          }
          return t(targetCount === 1 ? 'webErrMigrateConflictTargetOne' : 'webErrMigrateConflictTargetMany', {
            folder: res?.targetFolderName || '',
            count: targetCount,
          });
        }
        case 'WEB_ITEM_NOT_FOUND': return t('webErrItemNotFound');
        case 'WEB_DUP_URL': return t('webErrDupUrl');
        case 'WEB_DUP_URL_TARGET': return t('webErrDupUrlTarget');
        case 'WEB_STORE_UNAVAILABLE': return t('webErrStoreUnavailable');
        case 'WEB_STORE_PRIMARY_UNREADABLE': return t('webErrStorePrimaryUnreadable');
        case 'WEB_STORE_BACKUP_UNREADABLE': return t('webErrStoreBackupUnreadable');
        case 'WEB_STORE_CONFLICT_RELOAD': return t('webErrStoreConflictReload');
        case 'WEB_SAVE_UNCONFIRMED': return t('webErrSaveUnconfirmed');
        case 'WEB_SAVE_FAILED': return t('webErrSaveFailed');
        case 'WEB_ICON_TOO_LARGE': return t('webErrIconTooLarge');
        case 'WEB_ICON_PARSE_FAILED': return t('webErrIconParse');
        case 'WEB_OPEN_FAILED': return t('webErrOpenFailed');
        case 'WEB_FETCH_FAILED': return t('webIconFailed');
        default: return t(fallbackKey);
      }
    }

    function getData() {
      if (!state.websites || typeof state.websites !== 'object') {
        state.websites = { folders: [], items: [], totalCount: 0, storeStatus: { source: 'fresh', canAutoSave: true, errorCode: null } };
      }
      return state.websites;
    }

    function applyStoreState(nextState) {
      if (!nextState) return;
      state.websites = {
        folders: Array.isArray(nextState.folders) ? nextState.folders : [],
        items: Array.isArray(nextState.items) ? nextState.items : [],
        totalCount: Number(nextState.totalCount) || (Array.isArray(nextState.items) ? nextState.items.length : 0),
        storeStatus: nextState.storeStatus || { source: 'primary', canAutoSave: true, errorCode: null },
      };
      if (state.webActiveFolderId && !state.websites.folders.some(f => f.id === state.webActiveFolderId)) {
        state.webActiveFolderId = null;
      }
      renderDrawer();
      rerenderIfActive();
    }

    function rerenderIfActive() {
      if (state.activeTagId !== '__websites__') return;
      const winEl = document.querySelector('#tagArchiveBrowser .tag-browser-win');
      if (winEl) renderBubble(winEl);
    }

    function closeWebsiteModal() {
      if (typeof activeModalCleanup === 'function') {
        try { activeModalCleanup(); } catch {}
        activeModalCleanup = null;
      }
      const el = document.getElementById('websiteModalBackdrop');
      if (el) el.remove();
      if (state.modalOpen === 'website') {
        state.modalOpen = null;
      }
      scheduleSyncHitRects();
    }

    function hasOpenWebsiteModal() {
      return !!document.getElementById('websiteModalBackdrop');
    }

    function handleEscape() {
      if (hasOpenWebsiteModal()) {
        closeWebsiteModal();
        return true;
      }
      if (state.activeTagId === '__websites__') {
        if (state.webSearchQuery && state.webSearchQuery.trim()) {
          state.webSearchQuery = '';
          rerenderIfActive();
          return true;
        }
        if (state.webActiveFolderId) {
          state.webActiveFolderId = null;
          savedScrollTop = 0;
          rerenderIfActive();
          return true;
        }
      }
      return false;
    }

    function renderIconHtml(item, sizeClass = '') {
      const mono = getMonogramMeta(item.title, item.url);
      if (item.iconKey) {
        const src = api.getWebsiteIconUrl(item.iconKey);
        return `
          <div class="web-icon-box ${sizeClass}" data-fallback-ch="${escapeHtml(mono.ch)}" data-c1="${mono.c1}" data-c2="${mono.c2}">
            <img class="web-icon-img" src="${escapeHtml(src)}" alt="" draggable="false" />
          </div>
        `;
      }
      return `
        <div class="web-icon-box is-monogram ${sizeClass}" style="background:linear-gradient(135deg,${mono.c1},${mono.c2});">
          <span>${escapeHtml(mono.ch)}</span>
        </div>
      `;
    }

    function bindIconFallbacks(root) {
      root.querySelectorAll('.web-icon-img').forEach(img => {
        img.addEventListener('error', () => {
          const box = img.closest('.web-icon-box');
          if (!box) return;
          const ch = box.dataset.fallbackCh || 'W';
          const c1 = box.dataset.c1 || '#3b82f6';
          const c2 = box.dataset.c2 || '#1d4ed8';
          box.classList.add('is-monogram');
          box.style.background = `linear-gradient(135deg,${c1},${c2})`;
          box.innerHTML = `<span>${escapeHtml(ch)}</span>`;
        }, { once: true });
      });
    }

    function openItemUrlOnce(item) {
      if (!item || !item.id) return;
      if (Date.now() - justDraggedAt < 260) return;
      const now = Date.now();
      if (lastOpenedKey === item.id && now - lastOpenedAt < 450) return;
      lastOpenedKey = item.id;
      lastOpenedAt = now;
      api.openWebsite(item.id).then(res => {
        if (res && !res.ok) showToast(formatWebError(res, 'webErrOpenFailed'));
      }).catch(() => {});
    }

    async function performStoreReload({ closeModalOnSuccess = false, inlineMsgEl = null } = {}) {
      if (typeof api.reloadWebsites !== 'function') return { ok: false };
      const res = await api.reloadWebsites();
      if (res?.state) applyStoreState(res.state);
      if (res?.ok) {
        if (closeModalOnSuccess) closeWebsiteModal();
        showToast(t('webToastReloaded'));
      } else {
        const msg = formatWebError(res, 'webErrStoreUnavailable');
        if (inlineMsgEl) inlineMsgEl.textContent = msg;
        showToast(msg);
      }
      return res;
    }

    function needsStoreReload(res) {
      return !!(res && (res.needsReload || res.unconfirmed || res.state?.storeStatus?.canAutoSave === false));
    }

    function locateItemInView(targetItem) {
      if (!targetItem) return;
      state.webSearchQuery = '';
      state.webActiveFolderId = targetItem.folderId;
      highlightItemId = targetItem.id;
      rerenderIfActive();
      setTimeout(() => {
        if (highlightItemId === targetItem.id) highlightItemId = '';
      }, 2400);
    }

    // =========================================================================
    // Add / Edit Website Form Modal (W03 race-proof + W05 full i18n)
    // =========================================================================
    function openWebsiteFormModal({ editItem = null, prefillUrl = '', defaultFolderId = null } = {}) {
      closeWebsiteModal();
      document.getElementById('ctxMenu')?.remove();
      document.getElementById('nodeTagPickerPop')?.remove();

      const data = getData();
      const isEdit = !!editItem;
      const initFolderId = editItem
        ? editItem.folderId
        : (defaultFolderId && data.folders.some(f => f.id === defaultFolderId)
            ? defaultFolderId
            : (state.webActiveFolderId && data.folders.some(f => f.id === state.webActiveFolderId)
                ? state.webActiveFolderId
                : (data.folders[0]?.id || '')));

      const initialUrlKey = editItem ? clientCanonicalUrlKey(editItem.url) : '';
      let iconSource = editItem ? (editItem.iconSource || 'default') : 'default';
      let iconPngBase64 = null; // non-null only when newly fetched or picked
      let iconPreviewUrl = editItem?.iconKey ? api.getWebsiteIconUrl(editItem.iconKey) : '';
      // Decoupled provenance for title vs icon + explicit user default-icon lock + monotonic icon action seq (W03)
      let autoTitleForKey = '';
      let autoIconForKey = (editItem && iconSource === 'auto') ? initialUrlKey : '';
      let userExplicitDefaultIconForKey = (editItem && iconSource === 'default') ? initialUrlKey : '';
      let iconActionSeq = 0;
      let autoTitleValue = '';
      let userEditedTitle = isEdit;
      let fetchSeq = 0;
      let fetchDebounce = 0;
      let pasteFallbackTimer = 0;
      let justPasted = false;
      let lastObservedUrlKey = initialUrlKey;
      let lastDispatchedKey = '';
      let inlineNewFolderOpen = data.folders.length === 0 && !isEdit;
      let dupExistingItem = null;

      state.modalOpen = 'website';
      api.focusOverlay();

      const backdrop = document.createElement('div');
      backdrop.id = 'websiteModalBackdrop';
      backdrop.className = 'modal-backdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');

      const folderOptionsHtml = data.folders.length
        ? data.folders.map(f => `<option value="${escapeHtml(f.id)}" ${f.id === initFolderId ? 'selected' : ''}>${escapeHtml(f.name)}</option>`).join('')
        : `<option value="">${escapeHtml(t('webUncategorized'))}</option>`;

      const initToggleText = inlineNewFolderOpen
        ? (data.folders.length ? t('webSelectExistingFolder') : t('webInlineNewFolder'))
        : t('webInlineNewFolder');

      backdrop.innerHTML = `
        <div class="modal-card web-form-card">
          <div class="modal-head">
            <div class="modal-title">${escapeHtml(isEdit ? t('webFormEditTitle') : t('webFormAddTitle'))}</div>
            <button type="button" id="btnWebFormClose" class="icon-btn" title="${escapeHtml(t('webClose'))}">✕</button>
          </div>
          <div class="modal-body web-form-body">
            <div class="web-field">
              <label class="web-label" for="webFormUrl">${escapeHtml(t('webFieldUrl'))}</label>
              <input id="webFormUrl" type="text" class="set-input web-input" placeholder="${escapeHtml(t('webFieldUrlPh'))}" value="${escapeHtml(editItem?.url || prefillUrl || '')}" autocomplete="off" spellcheck="false" />
              <div id="webFormUrlHint" class="web-field-hint"></div>
            </div>

            <div class="web-field">
              <label class="web-label" for="webFormTitle">${escapeHtml(t('webFieldTitle'))}</label>
              <input id="webFormTitle" type="text" class="set-input web-input" placeholder="${escapeHtml(t('webFieldTitlePh'))}" value="${escapeHtml(editItem?.title || '')}" maxlength="80" autocomplete="off" />
            </div>

            <div class="web-field">
              <div class="web-label">${escapeHtml(t('webFieldIcon'))}</div>
              <div class="web-icon-editor">
                <div id="webFormIconPreview" class="web-icon-preview-slot"></div>
                <div class="web-icon-editor-right">
                  <div id="webFormIconStatus" class="web-icon-status"></div>
                  <div class="web-icon-btns">
                    <button type="button" id="btnWebIconRefetch" class="btn-soft web-mini-btn">${escapeHtml(t('webIconRefetch'))}</button>
                    <button type="button" id="btnWebIconPick" class="btn-soft web-mini-btn">${escapeHtml(t('webIconPick'))}</button>
                    <button type="button" id="btnWebIconDefault" class="btn-soft web-mini-btn">${escapeHtml(t('webIconDefault'))}</button>
                  </div>
                </div>
              </div>
            </div>

            <div class="web-field">
              <div class="web-label-row">
                <label class="web-label" for="webFormFolder">${escapeHtml(t('webFieldFolder'))}</label>
                <button type="button" id="btnWebToggleNewFolder" class="web-link-btn">${escapeHtml(initToggleText)}</button>
              </div>
              <select id="webFormFolder" class="set-select web-select" ${inlineNewFolderOpen ? 'style="display:none;"' : ''}>
                ${folderOptionsHtml}
              </select>
              <input id="webFormNewFolder" type="text" class="set-input web-input" placeholder="${escapeHtml(t('webInlineNewFolderPh'))}" maxlength="40" autocomplete="off" ${inlineNewFolderOpen ? '' : 'style="display:none;"'} />
            </div>

            <div id="webFormDupBar" class="web-dup-bar" style="display:none;">
              <span id="webFormDupMsg"></span>
              <button type="button" id="btnWebDupLocate" class="btn-soft web-mini-btn">${escapeHtml(t('webDupLocate'))}</button>
            </div>

            <div id="webFormReloadBar" class="web-dup-bar" style="display:none;">
              <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;">
                <span id="webFormReloadMsg"></span>
                <span style="font-size:11px;opacity:0.85;">${escapeHtml(t('webReloadDiscardsNote'))}</span>
              </div>
              <button type="button" id="btnWebFormReload" class="btn-soft web-mini-btn">${escapeHtml(t('webStoreReloadBtn'))}</button>
            </div>
          </div>
          <div class="modal-foot">
            <span class="modal-foot-hint" id="webFormFootError"></span>
            <div class="web-foot-btns">
              <button type="button" id="btnWebFormCancel" class="btn-soft">${escapeHtml(t('cancel'))}</button>
              <button type="button" id="btnWebFormSave" class="btn-hi">${escapeHtml(t('webSave'))}</button>
            </div>
          </div>
        </div>
      `;

      document.body.appendChild(backdrop);
      scheduleSyncHitRects();

      const clearAllFetchTimers = () => {
        if (fetchDebounce) { clearTimeout(fetchDebounce); fetchDebounce = 0; }
        if (pasteFallbackTimer) { clearTimeout(pasteFallbackTimer); pasteFallbackTimer = 0; }
      };
      activeModalCleanup = () => {
        fetchSeq++;
        clearAllFetchTimers();
      };

      const urlInput = backdrop.querySelector('#webFormUrl');
      const urlHint = backdrop.querySelector('#webFormUrlHint');
      const titleInput = backdrop.querySelector('#webFormTitle');
      const iconPreviewEl = backdrop.querySelector('#webFormIconPreview');
      const iconStatusEl = backdrop.querySelector('#webFormIconStatus');
      const folderSelect = backdrop.querySelector('#webFormFolder');
      const newFolderInput = backdrop.querySelector('#webFormNewFolder');
      const toggleNewFolderBtn = backdrop.querySelector('#btnWebToggleNewFolder');
      const dupBar = backdrop.querySelector('#webFormDupBar');
      const dupMsg = backdrop.querySelector('#webFormDupMsg');
      const dupLocateBtn = backdrop.querySelector('#btnWebDupLocate');
      const reloadBar = backdrop.querySelector('#webFormReloadBar');
      const reloadMsg = backdrop.querySelector('#webFormReloadMsg');
      const reloadBtn = backdrop.querySelector('#btnWebFormReload');
      const footError = backdrop.querySelector('#webFormFootError');

      reloadBtn?.addEventListener('click', () => {
        performStoreReload({ closeModalOnSuccess: true, inlineMsgEl: reloadMsg });
      });

      const updateIconPreview = () => {
        if (iconSource !== 'default' && iconPreviewUrl) {
          iconPreviewEl.innerHTML = `<div class="web-icon-box is-lg"><img class="web-icon-img" src="${escapeHtml(iconPreviewUrl)}" alt="" /></div>`;
          bindIconFallbacks(iconPreviewEl);
        } else {
          const mono = getMonogramMeta(titleInput.value.trim(), urlInput.value.trim());
          iconPreviewEl.innerHTML = `
            <div class="web-icon-box is-lg is-monogram" style="background:linear-gradient(135deg,${mono.c1},${mono.c2});">
              <span>${escapeHtml(mono.ch)}</span>
            </div>
          `;
        }
      };

      const hideDup = () => {
        dupExistingItem = null;
        dupBar.style.display = 'none';
      };

      const updateUrlHint = () => {
        hideDup();
        footError.textContent = '';
        const raw = urlInput.value.trim();
        if (!raw) {
          urlHint.textContent = '';
          urlHint.classList.remove('is-error');
          return null;
        }
        const norm = clientPreviewNormalizeUrl(raw);
        if (!norm.ok) {
          urlHint.textContent = formatWebError(norm, 'webErrUrlInvalid');
          urlHint.classList.add('is-error');
          return null;
        }
        urlHint.classList.remove('is-error');
        urlHint.textContent = norm.autoPrefixed ? t('webFinalUrl', { url: norm.url }) : '';
        return norm;
      };

      const clearStaleAutoMetaForUrlChange = newKey => {
        if (newKey === lastObservedUrlKey) return;
        lastObservedUrlKey = newKey;
        // Immediately invalidate any in-flight request from the previous URL
        fetchSeq++;
        iconActionSeq++;
        lastDispatchedKey = '';
        userExplicitDefaultIconForKey = '';
        if (iconSource === 'auto' && autoIconForKey !== newKey) {
          iconSource = 'default';
          iconPngBase64 = null;
          iconPreviewUrl = '';
          iconStatusEl.textContent = '';
          iconStatusEl.className = 'web-icon-status';
        }
        if (autoIconForKey !== newKey) {
          autoIconForKey = '';
        }
        if (!userEditedTitle && autoTitleValue && autoTitleForKey !== newKey) {
          if (titleInput.value.trim() === autoTitleValue) {
            titleInput.value = '';
          }
          autoTitleValue = '';
        }
        if (autoTitleForKey !== newKey) {
          autoTitleForKey = '';
        }
      };

      const triggerFetchMeta = async (forceRefetch = false) => {
        const norm = clientPreviewNormalizeUrl(urlInput.value);
        if (!norm.ok) return;
        const reqKey = clientCanonicalUrlKey(norm.url);
        const iconLockedByUser = !forceRefetch && (iconSource === 'custom' || userExplicitDefaultIconForKey === reqKey);
        if (!forceRefetch && iconLockedByUser && userEditedTitle) return;
        if (!forceRefetch && lastDispatchedKey === reqKey) return;
        lastDispatchedKey = reqKey;

        const seq = ++fetchSeq;
        const startIconSeq = iconActionSeq;
        if (!iconLockedByUser) {
          iconStatusEl.textContent = t('webIconFetching');
          iconStatusEl.className = 'web-icon-status is-loading';
        }
        try {
          const res = await api.fetchWebsiteMeta(norm.url);
          if (seq !== fetchSeq || !backdrop.isConnected) return;
          // Re-verify live input still matches the exact canonical URL that originated this request
          const liveNorm = clientPreviewNormalizeUrl(urlInput.value);
          const liveKey = liveNorm.ok ? clientCanonicalUrlKey(liveNorm.url) : '';
          if (!liveKey || liveKey !== reqKey) return;

          // Icon can ONLY be touched if no newer manual icon action happened while this fetch was in-flight!
          const canTouchIcon = (iconActionSeq === startIconSeq) && (forceRefetch || (iconSource !== 'custom' && userExplicitDefaultIconForKey !== reqKey));
          if (!res || !res.ok) {
            if (canTouchIcon) {
              iconStatusEl.textContent = formatWebError(res, 'webIconFailed');
              iconStatusEl.className = 'web-icon-status is-warn';
              if (forceRefetch) {
                iconSource = 'default';
                iconPngBase64 = null;
                iconPreviewUrl = '';
                autoIconForKey = '';
                updateIconPreview();
              }
            }
            return;
          }
          if (!userEditedTitle && res.title) {
            titleInput.value = res.title;
            autoTitleValue = res.title;
            autoTitleForKey = reqKey;
            if (iconSource === 'default') updateIconPreview();
          }
          if (!canTouchIcon) {
            // Respect subsequent explicit user choice (custom image OR default icon) while keeping title independent!
            return;
          }
          if (res.skippedNetwork) {
            iconStatusEl.textContent = t('webIconPrivate');
            iconStatusEl.className = 'web-icon-status';
            iconSource = 'default';
            iconPngBase64 = null;
            iconPreviewUrl = '';
            autoIconForKey = '';
            updateIconPreview();
            return;
          }
          if (res.iconDataUrl && res.iconPngBase64) {
            iconSource = 'auto';
            iconPngBase64 = res.iconPngBase64;
            iconPreviewUrl = res.iconDataUrl;
            autoIconForKey = reqKey;
            iconStatusEl.textContent = t('webIconReady');
            iconStatusEl.className = 'web-icon-status is-ok';
            updateIconPreview();
          } else {
            iconStatusEl.textContent = t('webIconFailed');
            iconStatusEl.className = 'web-icon-status is-warn';
            iconSource = 'default';
            iconPngBase64 = null;
            iconPreviewUrl = '';
            autoIconForKey = '';
            updateIconPreview();
          }
        } catch {
          if (seq !== fetchSeq || !backdrop.isConnected) return;
          if (iconActionSeq === startIconSeq && (forceRefetch || iconSource !== 'custom')) {
            iconStatusEl.textContent = t('webIconFailed');
            iconStatusEl.className = 'web-icon-status is-warn';
          }
        }
      };

      const scheduleUnifiedFetch = delayMs => {
        if (fetchDebounce) { clearTimeout(fetchDebounce); fetchDebounce = 0; }
        fetchDebounce = setTimeout(() => {
          fetchDebounce = 0;
          triggerFetchMeta(false);
        }, delayMs);
      };

      const handleUrlChanged = (delayMs = 320) => {
        if (pasteFallbackTimer) { clearTimeout(pasteFallbackTimer); pasteFallbackTimer = 0; }
        const norm = updateUrlHint();
        const newKey = norm ? clientCanonicalUrlKey(norm.url) : '';
        clearStaleAutoMetaForUrlChange(newKey);
        updateIconPreview();
        if (norm) {
          scheduleUnifiedFetch(delayMs);
        } else {
          if (fetchDebounce) { clearTimeout(fetchDebounce); fetchDebounce = 0; }
          fetchSeq++;
        }
      };

      urlInput.addEventListener('input', () => {
        const delay = justPasted ? 25 : 320;
        justPasted = false;
        handleUrlChanged(delay);
      });
      urlInput.addEventListener('paste', () => {
        justPasted = true;
        if (pasteFallbackTimer) clearTimeout(pasteFallbackTimer);
        // Fallback only if a synthetic paste event doesn't follow up with an input event
        pasteFallbackTimer = setTimeout(() => {
          pasteFallbackTimer = 0;
          if (!justPasted) return;
          justPasted = false;
          handleUrlChanged(0);
        }, 25);
      });
      titleInput.addEventListener('input', () => {
        const cur = titleInput.value.trim();
        userEditedTitle = cur.length > 0 && cur !== autoTitleValue;
        if (!cur) autoTitleValue = '';
        if (iconSource === 'default') updateIconPreview();
      });

      backdrop.querySelector('#btnWebIconRefetch').addEventListener('click', () => {
        clearAllFetchTimers();
        iconActionSeq++;
        userExplicitDefaultIconForKey = '';
        lastDispatchedKey = '';
        triggerFetchMeta(true);
      });
      backdrop.querySelector('#btnWebIconPick').addEventListener('click', async () => {
        const res = await api.pickWebsiteIcon();
        if (!res || res.canceled) return;
        if (res.ok && res.iconDataUrl && res.iconPngBase64) {
          iconActionSeq++;
          userExplicitDefaultIconForKey = '';
          iconSource = 'custom';
          iconPngBase64 = res.iconPngBase64;
          iconPreviewUrl = res.iconDataUrl;
          autoIconForKey = '';
          iconStatusEl.textContent = t('webIconReady');
          iconStatusEl.className = 'web-icon-status is-ok';
          updateIconPreview();
        } else {
          showToast(formatWebError(res, 'webErrIconParse'));
        }
      });
      backdrop.querySelector('#btnWebIconDefault').addEventListener('click', () => {
        // Lock icon explicitly to default for current URL WITHOUT clearing autoTitleForKey or blocking title fetch!
        iconActionSeq++;
        const curNorm = clientPreviewNormalizeUrl(urlInput.value);
        userExplicitDefaultIconForKey = curNorm.ok ? clientCanonicalUrlKey(curNorm.url) : '';
        iconSource = 'default';
        iconPngBase64 = null;
        iconPreviewUrl = '';
        autoIconForKey = '';
        iconStatusEl.textContent = '';
        iconStatusEl.className = 'web-icon-status';
        updateIconPreview();
      });

      toggleNewFolderBtn.addEventListener('click', () => {
        inlineNewFolderOpen = !inlineNewFolderOpen;
        folderSelect.style.display = inlineNewFolderOpen ? 'none' : '';
        newFolderInput.style.display = inlineNewFolderOpen ? '' : 'none';
        toggleNewFolderBtn.textContent = inlineNewFolderOpen
          ? (data.folders.length ? t('webSelectExistingFolder') : t('webInlineNewFolder'))
          : t('webInlineNewFolder');
        if (inlineNewFolderOpen) newFolderInput.focus();
      });

      dupLocateBtn.addEventListener('click', () => {
        if (!dupExistingItem) return;
        const target = dupExistingItem;
        closeWebsiteModal();
        locateItemInView(target);
      });

      const doSave = async () => {
        const norm = updateUrlHint();
        if (!norm) {
          footError.textContent = urlHint.textContent || t('webErrUrlInvalid');
          urlInput.focus();
          return;
        }
        const submitKey = clientCanonicalUrlKey(norm.url);
        // Decoupled submit-time provenance guards (W03):
        // - auto icon checked strictly against autoIconForKey
        // - auto title checked strictly against autoTitleForKey (unaffected by clicking Default Icon!)
        let submitIconSource = iconSource;
        let submitIconPngBase64 = iconPngBase64;
        if (submitIconSource === 'auto' && autoIconForKey !== submitKey) {
          submitIconSource = 'default';
          submitIconPngBase64 = null;
        }
        let submitTitle = titleInput.value.trim();
        if (!userEditedTitle && autoTitleValue && submitTitle === autoTitleValue && autoTitleForKey !== submitKey) {
          submitTitle = '';
        }

        const saveBtn = backdrop.querySelector('#btnWebFormSave');
        saveBtn.disabled = true;
        try {
          const payload = {
            id: editItem ? editItem.id : undefined,
            url: norm.url,
            title: submitTitle,
            folderId: inlineNewFolderOpen ? '' : folderSelect.value,
            newFolderName: inlineNewFolderOpen ? newFolderInput.value.trim() : '',
            uncategorizedLabel: t('webUncategorized'),
            iconSource: submitIconSource,
            iconPngBase64: submitIconPngBase64,
          };
          const res = await api.saveWebsiteItem(payload);
          if (res?.ok) {
            const targetFolderId = res.item?.folderId || state.webActiveFolderId;
            closeWebsiteModal();
            if (targetFolderId) state.webActiveFolderId = targetFolderId;
            applyStoreState(res.state);
            showToast(isEdit
              ? t('webToastUpdated', { title: res.item.title })
              : t('webToastSaved', { title: res.item.title }));
          } else if (res?.duplicate && res.existingItem) {
            clearAllFetchTimers();
            dupExistingItem = res.existingItem;
            dupMsg.textContent = formatWebError(res, 'webErrDupUrl');
            dupBar.style.display = 'flex';
            if (reloadBar) reloadBar.style.display = 'none';
          } else {
            if (res?.state) applyStoreState(res.state);
            const msg = formatWebError(res, 'webErrSaveFailed');
            if (needsStoreReload(res) && reloadBar && reloadMsg) {
              footError.textContent = '';
              reloadMsg.textContent = msg;
              reloadBar.style.display = 'flex';
            } else {
              footError.textContent = msg;
            }
          }
        } finally {
          if (saveBtn.isConnected) saveBtn.disabled = false;
        }
      };

      backdrop.querySelector('#btnWebFormSave').addEventListener('click', doSave);
      backdrop.querySelector('#btnWebFormCancel').addEventListener('click', closeWebsiteModal);
      backdrop.querySelector('#btnWebFormClose').addEventListener('click', closeWebsiteModal);
      backdrop.addEventListener('mousedown', ev => {
        if (ev.target === backdrop) closeWebsiteModal();
      });
      backdrop.addEventListener('keydown', ev => {
        if (ev.key === 'Enter' && ev.target?.tagName === 'INPUT') {
          ev.preventDefault();
          doSave();
        }
      });

      updateIconPreview();
      if (!isEdit && prefillUrl) {
        const norm = updateUrlHint();
        lastObservedUrlKey = norm ? clientCanonicalUrlKey(norm.url) : '';
        triggerFetchMeta(false);
        titleInput.focus();
      } else if (!isEdit) {
        urlInput.focus();
      } else {
        titleInput.focus();
      }
    }

    // =========================================================================
    // Create / Rename Folder Modal
    // =========================================================================
    function openFolderNameModal({ folder = null } = {}) {
      closeWebsiteModal();
      document.getElementById('ctxMenu')?.remove();
      const isRename = !!folder;
      state.modalOpen = 'website';
      api.focusOverlay();

      const backdrop = document.createElement('div');
      backdrop.id = 'websiteModalBackdrop';
      backdrop.className = 'modal-backdrop';
      backdrop.innerHTML = `
        <div class="modal-card web-folder-modal-card">
          <div class="modal-head">
            <div class="modal-title">${escapeHtml(isRename ? t('webRenameFolder') : t('webNewFolder').replace(/^[＋+]\s*/, ''))}</div>
            <button type="button" id="btnWebFldClose" class="icon-btn" title="${escapeHtml(t('webClose'))}">✕</button>
          </div>
          <div class="modal-body web-form-body">
            <div class="web-field">
              <label class="web-label" for="webFolderNameInput">${escapeHtml(t('webFieldFolder'))}</label>
              <input id="webFolderNameInput" type="text" class="set-input web-input" placeholder="${escapeHtml(t('webInlineNewFolderPh'))}" value="${escapeHtml(folder?.name || '')}" maxlength="40" autocomplete="off" />
              <div id="webFolderNameErr" class="web-field-hint is-error"></div>
              <div id="webFldReloadBar" class="web-dup-bar" style="display:none;">
                <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;">
                  <span id="webFldReloadMsg"></span>
                  <span style="font-size:11px;opacity:0.85;">${escapeHtml(t('webReloadDiscardsNote'))}</span>
                </div>
                <button type="button" id="btnWebFldReload" class="btn-soft web-mini-btn">${escapeHtml(t('webStoreReloadBtn'))}</button>
              </div>
            </div>
          </div>
          <div class="modal-foot">
            <span></span>
            <div class="web-foot-btns">
              <button type="button" id="btnWebFldCancel" class="btn-soft">${escapeHtml(t('cancel'))}</button>
              <button type="button" id="btnWebFldSave" class="btn-hi">${escapeHtml(t('webSave'))}</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(backdrop);
      scheduleSyncHitRects();

      const inp = backdrop.querySelector('#webFolderNameInput');
      const errEl = backdrop.querySelector('#webFolderNameErr');
      const fldReloadBar = backdrop.querySelector('#webFldReloadBar');
      const fldReloadMsg = backdrop.querySelector('#webFldReloadMsg');
      backdrop.querySelector('#btnWebFldReload')?.addEventListener('click', () => {
        performStoreReload({ closeModalOnSuccess: true, inlineMsgEl: fldReloadMsg });
      });

      const submit = async () => {
        const name = inp.value.trim();
        if (!name) { errEl.textContent = t('webErrFolderEmpty'); inp.focus(); return; }
        const res = isRename
          ? await api.renameWebsiteFolder(folder.id, name)
          : await api.createWebsiteFolder(name);
        if (res?.ok) {
          closeWebsiteModal();
          applyStoreState(res.state);
          showToast(isRename
            ? t('webToastRenamedFolder', { name })
            : t('webToastCreatedFolder', { name }));
        } else {
          if (res?.state) applyStoreState(res.state);
          const msg = formatWebError(res, 'webErrActionFailed');
          if (needsStoreReload(res) && fldReloadBar && fldReloadMsg) {
            errEl.textContent = '';
            fldReloadMsg.textContent = msg;
            fldReloadBar.style.display = 'flex';
          } else {
            errEl.textContent = msg;
          }
        }
      };
      backdrop.querySelector('#btnWebFldSave').addEventListener('click', submit);
      backdrop.querySelector('#btnWebFldCancel').addEventListener('click', closeWebsiteModal);
      backdrop.querySelector('#btnWebFldClose').addEventListener('click', closeWebsiteModal);
      backdrop.addEventListener('mousedown', ev => { if (ev.target === backdrop) closeWebsiteModal(); });
      inp.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); submit(); } });
      inp.focus();
      inp.select();
    }

    // =========================================================================
    // Delete / Migrate Folder Modal (W02 conflict pause & locate + W05 full i18n)
    // =========================================================================
    function openDeleteFolderModal(folder) {
      closeWebsiteModal();
      document.getElementById('ctxMenu')?.remove();
      const data = getData();
      const count = data.items.filter(it => it.folderId === folder.id).length;
      const otherFolders = data.folders.filter(f => f.id !== folder.id);
      const hasUncatOther = otherFolders.some(f => f.id === UNCATEGORIZED_ID);
      const isEmpty = count === 0;
      let conflictItemToLocate = null;

      state.modalOpen = 'website';
      api.focusOverlay();

      const backdrop = document.createElement('div');
      backdrop.id = 'websiteModalBackdrop';
      backdrop.className = 'modal-backdrop';

      let bodyHtml = '';
      if (isEmpty) {
        bodyHtml = `<div class="web-confirm-desc">${escapeHtml(t('webConfirmDeleteEmpty', { name: folder.name }))}</div>`;
      } else {
        const opts = [
          ...otherFolders.map(f => `<option value="${escapeHtml(f.id)}">${escapeHtml(f.name)}</option>`),
          ...(!hasUncatOther && folder.id !== UNCATEGORIZED_ID
            ? [`<option value="${UNCATEGORIZED_ID}">${escapeHtml(t('webUncategorized'))} ${escapeHtml(t('webAutoCreateSuffix'))}</option>`]
            : []),
        ].join('');
        const migrateDesc = t(count === 1 ? 'webConfirmMigrateOne' : 'webConfirmMigrateMany', { name: folder.name, count });
        bodyHtml = `
          <div class="web-confirm-desc">${escapeHtml(migrateDesc)}</div>
          <div class="web-field" style="margin-top:10px;">
            <select id="webMigrateTarget" class="set-select web-select">${opts}</select>
            <div id="webMigrateErr" class="web-field-hint is-error"></div>
            <div id="webMigrateConflictBar" class="web-dup-bar" style="display:none;">
              <span id="webMigrateConflictMsg"></span>
              <button type="button" id="btnWebMigrateLocate" class="btn-soft web-mini-btn">${escapeHtml(t('webLocateConflict'))}</button>
            </div>
          </div>
        `;
      }

      const canMigrate = isEmpty || otherFolders.length > 0 || folder.id !== UNCATEGORIZED_ID;
      backdrop.innerHTML = `
        <div class="modal-card web-folder-modal-card">
          <div class="modal-head">
            <div class="modal-title">${escapeHtml(isEmpty ? t('webDeleteFolder') : t('webMigrateTitle'))}</div>
            <button type="button" id="btnWebDelClose" class="icon-btn" title="${escapeHtml(t('webClose'))}">✕</button>
          </div>
          <div class="modal-body web-form-body">
            ${canMigrate ? bodyHtml : `<div class="web-confirm-desc">${escapeHtml(t('webNoMigrateTarget', { name: folder.name }))}</div>`}
            <div id="webMigrateReloadBar" class="web-dup-bar" style="display:none;">
              <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;">
                <span id="webMigrateReloadMsg"></span>
                <span style="font-size:11px;opacity:0.85;">${escapeHtml(t('webReloadDiscardsNote'))}</span>
              </div>
              <button type="button" id="btnWebMigrateReload" class="btn-soft web-mini-btn">${escapeHtml(t('webStoreReloadBtn'))}</button>
            </div>
          </div>
          <div class="modal-foot">
            <span></span>
            <div class="web-foot-btns">
              <button type="button" id="btnWebDelCancel" class="btn-soft">${escapeHtml(t('cancel'))}</button>
              ${canMigrate ? `<button type="button" id="btnWebDelConfirm" class="btn-hi web-btn-danger">${escapeHtml(isEmpty ? t('webDeleteFolder') : t('webMigrateBtn'))}</button>` : ''}
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(backdrop);
      scheduleSyncHitRects();

      const targetSelect = backdrop.querySelector('#webMigrateTarget');
      const errEl = backdrop.querySelector('#webMigrateErr');
      const conflictBar = backdrop.querySelector('#webMigrateConflictBar');
      const conflictMsg = backdrop.querySelector('#webMigrateConflictMsg');
      const locateConflictBtn = backdrop.querySelector('#btnWebMigrateLocate');
      const migReloadBar = backdrop.querySelector('#webMigrateReloadBar');
      const migReloadMsg = backdrop.querySelector('#webMigrateReloadMsg');
      backdrop.querySelector('#btnWebMigrateReload')?.addEventListener('click', () => {
        performStoreReload({ closeModalOnSuccess: true, inlineMsgEl: migReloadMsg });
      });

      targetSelect?.addEventListener('change', () => {
        conflictItemToLocate = null;
        if (errEl) errEl.textContent = '';
        if (conflictBar) conflictBar.style.display = 'none';
      });

      locateConflictBtn?.addEventListener('click', () => {
        if (!conflictItemToLocate) return;
        const target = conflictItemToLocate;
        closeWebsiteModal();
        locateItemInView(target);
      });

      backdrop.querySelector('#btnWebDelCancel').addEventListener('click', closeWebsiteModal);
      backdrop.querySelector('#btnWebDelClose').addEventListener('click', closeWebsiteModal);
      backdrop.addEventListener('mousedown', ev => { if (ev.target === backdrop) closeWebsiteModal(); });

      backdrop.querySelector('#btnWebDelConfirm')?.addEventListener('click', async () => {
        const targetId = isEmpty ? null : (targetSelect?.value || null);
        const res = await api.deleteWebsiteFolder(folder.id, targetId, t('webUncategorized'));
        if (res?.ok) {
          closeWebsiteModal();
          if (state.webActiveFolderId === folder.id) state.webActiveFolderId = null;
          applyStoreState(res.state);
          showToast(isEmpty
            ? t('webToastDeletedFolder', { name: folder.name })
            : t(res.movedCount === 1 ? 'webToastMigratedFolderOne' : 'webToastMigratedFolderMany', { count: res.movedCount, name: folder.name }));
        } else if (res?.conflict && conflictBar && conflictMsg) {
          if (errEl) errEl.textContent = '';
          const firstSource = Array.isArray(res.sourceDuplicates) ? res.sourceDuplicates[0] : null;
          const firstTarget = Array.isArray(res.targetConflicts) ? res.targetConflicts[0] : null;
          const picked = (res.conflictScope === 'source' ? firstSource : (firstTarget || firstSource)) || (Array.isArray(res.conflicts) ? res.conflicts[0] : null);
          conflictItemToLocate = picked?.sourceItem || picked?.existingItem || null;
          conflictMsg.textContent = formatWebError(res, 'webErrMigrateConflict');
          conflictBar.style.display = 'flex';
        } else {
          if (res?.state) applyStoreState(res.state);
          const msg = formatWebError(res, 'webErrActionFailed');
          if (needsStoreReload(res) && migReloadBar && migReloadMsg) {
            if (errEl) errEl.textContent = '';
            migReloadMsg.textContent = msg;
            migReloadBar.style.display = 'flex';
          } else if (errEl) {
            errEl.textContent = msg;
          } else {
            showToast(msg);
          }
        }
      });
    }

    // =========================================================================
    // Context Menus (Folder & Website Item)
    // =========================================================================
    function showSimpleMenu(x, y, entries) {
      document.getElementById('ctxMenu')?.remove();
      const menu = document.createElement('div');
      menu.id = 'ctxMenu';
      menu.className = 'ctx-menu';
      for (const ent of entries) {
        if (ent.sep) {
          const s = document.createElement('div');
          s.className = 'ctx-sep';
          menu.appendChild(s);
          continue;
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ctx-item' + (ent.danger ? ' danger' : '');
        btn.textContent = ent.label;
        btn.addEventListener('click', ev => {
          ev.stopPropagation();
          menu.remove();
          scheduleSyncHitRects();
          ent.onClick();
        });
        menu.appendChild(btn);
      }
      document.body.appendChild(menu);
      const mr = menu.getBoundingClientRect();
      const left = Math.max(8, Math.min(window.innerWidth - mr.width - 8, x));
      const top = Math.max(8, Math.min(window.innerHeight - mr.height - 8, y));
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
      scheduleSyncHitRects();

      const onDown = ev => {
        if (!menu.contains(ev.target)) {
          menu.remove();
          document.removeEventListener('mousedown', onDown, true);
          scheduleSyncHitRects();
        }
      };
      setTimeout(() => document.addEventListener('mousedown', onDown, true), 0);
    }

    function openFolderContextMenu(folder, x, y) {
      showSimpleMenu(x, y, [
        {
          label: t('webOpenFolder'),
          onClick: () => {
            state.webActiveFolderId = folder.id;
            savedScrollTop = 0;
            rerenderIfActive();
          },
        },
        { label: t('webRenameFolder'), onClick: () => openFolderNameModal({ folder }) },
        { sep: true },
        { label: t('webDeleteFolder'), danger: true, onClick: () => openDeleteFolderModal(folder) },
      ]);
    }

    function openItemContextMenu(item, x, y) {
      const data = getData();
      const otherFolders = data.folders.filter(f => f.id !== item.folderId);
      const entries = [
        { label: t('webOpen'), onClick: () => openItemUrlOnce(item) },
        {
          label: t('webCopyUrl'),
          onClick: async () => {
            const res = await api.copyWebsiteUrl(item.id);
            if (res?.ok) showToast(t('webToastCopied'));
            else showToast(formatWebError(res, 'webErrActionFailed'));
          },
        },
        { label: t('webEdit'), onClick: () => openWebsiteFormModal({ editItem: item }) },
      ];
      if (otherFolders.length) {
        entries.push({ sep: true });
        for (const f of otherFolders) {
          entries.push({
            label: `${t('webMoveTo')} → ${f.name}`,
            onClick: async () => {
              const res = await api.moveWebsiteItem(item.id, f.id);
              if (res?.ok) {
                applyStoreState(res.state);
                showToast(t('webToastMoved', { title: item.title, folder: f.name }));
              } else {
                if (res?.state) applyStoreState(res.state);
                showToast(formatWebError(res, 'webErrActionFailed'));
              }
            },
          });
        }
      }
      entries.push({ sep: true });
      entries.push({
        label: t('webDelete'),
        danger: true,
        onClick: async () => {
          const res = await api.deleteWebsiteItem(item.id);
          if (res?.ok) {
            applyStoreState(res.state);
            showToast(t('webToastDeletedItem', { title: item.title }));
          } else {
            if (res?.state) applyStoreState(res.state);
            showToast(formatWebError(res, 'webErrActionFailed'));
          }
        },
      });
      showSimpleMenu(x, y, entries);
    }

    // =========================================================================
    // Sidebar Row Creation (Isolated from File Drops!)
    // =========================================================================
    function createSidebarRow() {
      const data = getData();
      const row = document.createElement('div');
      row.className = 'tag-archive-row' + (state.activeTagId === '__websites__' ? ' active-tag' : '');
      row.dataset.tid = '__websites__';
      row.innerHTML = `
        <span class="tag-archive-dot is-websites">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="8" cy="8" r="6"/>
            <ellipse cx="8" cy="8" rx="2.7" ry="6"/>
            <line x1="2.3" y1="8" x2="13.7" y2="8"/>
          </svg>
        </span>
        <span class="tag-archive-name">${escapeHtml(t('websites'))}</span>
        <span class="tag-archive-count">${data.items.length}</span>
      `;

      row.addEventListener('mouseenter', () => {
        if (state.activeTagId === '__search__' && state.searchQuery.trim() && document.activeElement === document.getElementById('drawerSearch')) return;
        ctx.trySidebarHover(() => ctx.openTagArchiveBrowser('__websites__', true, row), row);
      });
      row.addEventListener('click', () => {
        state.hasPointerMovedSinceOpen = true;
        state.pendingHoverAction = null;
        const ds = document.getElementById('drawerSearch');
        if (document.activeElement === ds) ds.blur();
        ctx.openTagArchiveBrowser('__websites__', false, row);
      });

      // Strict isolated drag/drop: accept ONLY browser URL drops, reject local files & internal drags without bubbling!
      row.addEventListener('dragover', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        if (state.dragCardRelPath || state.dragCardRelPaths.length || state.dragTagId) {
          ev.dataTransfer.dropEffect = 'none';
          row.classList.remove('drop-target');
          return;
        }
        ev.dataTransfer.dropEffect = 'copy';
        row.classList.add('drop-target');
      });
      row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
      row.addEventListener('drop', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        row.classList.remove('drop-target');
        if (state.dragCardRelPath || state.dragCardRelPaths.length || state.dragTagId) return;
        const parsed = extractDroppedWebUrl(ev.dataTransfer);
        if (parsed.kind === 'url') {
          ctx.openTagArchiveBrowser('__websites__', true, row);
          openWebsiteFormModal({ prefillUrl: parsed.url });
        } else {
          showToast(t('webDropFilesOnlyHint'));
        }
      });

      return row;
    }

    // =========================================================================
    // Main Floating Bubble View (Home Folders / Inside Folder / Search)
    // =========================================================================
    function renderBubble(winEl) {
      // Clean up any residual file-view drag handlers & file selections
      winEl.ondragover = null;
      winEl.ondragleave = null;
      winEl.ondrop = null;
      winEl.classList.remove('drop-active');
      delete winEl.dataset.dropHint;

      const prevBody = winEl.querySelector('#webBrowserBody');
      if (prevBody) savedScrollTop = prevBody.scrollTop;

      const data = getData();
      const activeFolder = state.webActiveFolderId
        ? data.folders.find(f => f.id === state.webActiveFolderId) || null
        : null;
      const q = String(state.webSearchQuery || '').trim();
      const qLow = q.toLowerCase();

      const folderMap = new Map(data.folders.map(f => [f.id, f]));
      const activeItems = activeFolder
        ? data.items.filter(it => it.folderId === activeFolder.id).sort((a, b) => a.order - b.order)
        : [];

      const searchMatches = qLow
        ? data.items.filter(it => {
            const host = extractHostDisplay(it.url).toLowerCase();
            return it.title.toLowerCase().includes(qLow)
              || host.includes(qLow)
              || it.url.toLowerCase().includes(qLow);
          })
        : [];

      let storeBannerHtml = '';
      if (data.storeStatus && data.storeStatus.canAutoSave === false) {
        const bannerText = formatWebError({ errorCode: data.storeStatus.errorCode || 'WEB_STORE_UNAVAILABLE' }, 'webStoreBrokenBanner');
        storeBannerHtml = `
          <div class="web-store-warn-banner">
            <span>${escapeHtml(bannerText)}</span>
            <button type="button" id="btnWebStoreReload" class="btn-soft web-mini-btn">${escapeHtml(t('webStoreReloadBtn'))}</button>
          </div>
        `;
      } else if (data.storeStatus && data.storeStatus.source === 'tmp-candidate') {
        storeBannerHtml = `
          <div class="web-store-warn-banner">
            <span>${escapeHtml(t('webStoreTmpRecoveredBanner'))}</span>
            <button type="button" id="btnWebStoreReload" class="btn-soft web-mini-btn">${escapeHtml(t('webStoreReloadBtn'))}</button>
          </div>
        `;
      }

      // Header HTML
      let titleHtml = '';
      if (activeFolder && !q) {
        titleHtml = `
          <button type="button" id="btnWebBack" class="web-back-btn" title="${escapeHtml(t('websites'))}">
            <span>‹ ${escapeHtml(t('websites'))}</span>
          </button>
          <span class="web-crumb-sep">/</span>
          <span class="tag-browser-title-text">${escapeHtml(activeFolder.name)}</span>
          <span class="pill-count">${escapeHtml(formatCount(activeItems.length))}</span>
        `;
      } else {
        titleHtml = `
          <span class="tag-archive-dot is-websites" style="width:18px;height:18px;border-radius:6px;">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
              <circle cx="8" cy="8" r="6"/><ellipse cx="8" cy="8" rx="2.7" ry="6"/><line x1="2.3" y1="8" x2="13.7" y2="8"/>
            </svg>
          </span>
          <span class="tag-browser-title-text">${escapeHtml(t('websites'))}</span>
          <span class="pill-count">${escapeHtml(q ? `${searchMatches.length} / ${data.items.length}` : formatCount(data.items.length))}</span>
        `;
      }

      // Body HTML
      let bodyHtml = '';
      if (q) {
        if (searchMatches.length) {
          bodyHtml = `<div class="web-site-grid" id="webSiteGrid">${searchMatches.map(it => {
            const srcFolder = folderMap.get(it.folderId);
            const host = extractHostDisplay(it.url);
            return `
              <div class="web-site-card ${highlightItemId === it.id ? 'web-card-highlight' : ''}" data-item-id="${escapeHtml(it.id)}" title="${escapeHtml(it.title)}\n${escapeHtml(host)}">
                ${renderIconHtml(it)}
                <div class="web-site-name">${escapeHtml(it.title)}</div>
                ${srcFolder ? `<div class="web-site-source">${escapeHtml(srcFolder.name)}</div>` : ''}
              </div>
            `;
          }).join('')}</div>`;
        } else {
          bodyHtml = `<div class="web-empty-state"><div class="web-empty-sub">${escapeHtml(t('webSearchEmpty'))}</div></div>`;
        }
      } else if (activeFolder) {
        if (activeItems.length) {
          bodyHtml = `<div class="web-site-grid" id="webSiteGrid">${activeItems.map(it => {
            const host = extractHostDisplay(it.url);
            return `
              <div class="web-site-card ${highlightItemId === it.id ? 'web-card-highlight' : ''}" data-item-id="${escapeHtml(it.id)}" draggable="true" title="${escapeHtml(it.title)}\n${escapeHtml(host)}">
                ${renderIconHtml(it)}
                <div class="web-site-name">${escapeHtml(it.title)}</div>
              </div>
            `;
          }).join('')}</div>`;
        } else {
          bodyHtml = `
            <div class="web-empty-state">
              <div class="web-empty-sub">${escapeHtml(t('webFolderEmpty'))}</div>
              <div class="web-empty-actions">
                <button type="button" id="btnWebEmptyAdd" class="btn-hi">${escapeHtml(t('webAddSite'))}</button>
              </div>
            </div>
          `;
        }
      } else if (data.folders.length === 0 && data.items.length === 0) {
        bodyHtml = `
          <div class="web-empty-state">
            <div class="web-empty-globe">
              <svg width="34" height="34" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.15">
                <circle cx="8" cy="8" r="6"/><ellipse cx="8" cy="8" rx="2.7" ry="6"/><line x1="2.3" y1="8" x2="13.7" y2="8"/>
              </svg>
            </div>
            <div class="web-empty-title">${escapeHtml(t('webEmptyTitle'))}</div>
            <div class="web-empty-sub">${escapeHtml(t('webEmptySub'))}</div>
            <div class="web-empty-actions">
              <button type="button" id="btnWebEmptyNewFolder" class="btn-soft">${escapeHtml(t('webNewFolder'))}</button>
              <button type="button" id="btnWebEmptyAdd" class="btn-hi">${escapeHtml(t('webAddSite'))}</button>
            </div>
          </div>
        `;
      } else {
        bodyHtml = `<div class="web-folder-grid" id="webFolderGrid">${data.folders.map(f => {
          const fItems = data.items.filter(it => it.folderId === f.id).sort((a, b) => a.order - b.order);
          const preview4 = fItems.slice(0, 4);
          const coverHtml = preview4.length
            ? `<div class="web-folder-mosaic">${preview4.map(it => renderIconHtml(it, 'is-mini')).join('')}</div>`
            : `<div class="web-folder-mosaic is-empty">
                <svg width="26" height="26" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M1.8 4.2a1.2 1.2 0 0 1 1.2-1.2h3.2l1.4 1.5h5.4a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3a1.2 1.2 0 0 1-1.2-1.2V4.2Z"/>
                </svg>
              </div>`;
          return `
            <div class="web-folder-card" data-folder-id="${escapeHtml(f.id)}" draggable="true" title="${escapeHtml(f.name)} (${escapeHtml(formatCount(fItems.length))})">
              ${coverHtml}
              <div class="web-folder-name">${escapeHtml(f.name)}</div>
              <div class="web-folder-count">${escapeHtml(formatCount(fItems.length))}</div>
            </div>
          `;
        }).join('')}</div>`;
      }

      winEl.innerHTML = `
        <div class="tag-browser-head web-browser-head">
          <div class="tag-browser-title">${titleHtml}</div>
          <div class="tag-browser-sortbar web-toolbar">
            <div class="web-search-box">
              <input id="webSearchInput" type="text" class="web-search-input" placeholder="${escapeHtml(t('webSearchPh'))}" title="${escapeHtml(t('webSearchTitle'))}" value="${escapeHtml(state.webSearchQuery || '')}" autocomplete="off" />
              ${q ? `<button type="button" id="btnWebClearSearch" class="web-search-clear" title="${escapeHtml(t('webClearSearch'))}">×</button>` : ''}
            </div>
            ${!activeFolder && !q ? `<button type="button" id="btnWebNewFolder" class="tag-sort-btn">${escapeHtml(t('webNewFolder'))}</button>` : ''}
            <button type="button" id="btnWebAddSite" class="tag-sort-btn web-btn-primary">${escapeHtml(t('webAddSite'))}</button>
            <button type="button" id="btnCloseTagBrowser" class="icon-btn" title="${escapeHtml(t('webClose'))}">✕</button>
          </div>
        </div>
        ${storeBannerHtml}
        <div class="tag-browser-body web-browser-body" id="webBrowserBody">${bodyHtml}</div>
        <div class="tag-browser-foot">
          <span>${escapeHtml(t('webFootHint'))}</span>
        </div>
      `;

      bindIconFallbacks(winEl);

      winEl.querySelector('#btnWebStoreReload')?.addEventListener('click', () => {
        performStoreReload({ closeModalOnSuccess: false });
      });

      // Preserve scroll & search input focus seamlessly across re-renders
      const bodyEl = winEl.querySelector('#webBrowserBody');
      if (bodyEl && savedScrollTop > 0) bodyEl.scrollTop = savedScrollTop;

      const searchInp = winEl.querySelector('#webSearchInput');
      if (searchInp) {
        searchInp.addEventListener('focus', () => {
          api.focusOverlay();
          scheduleSyncHitRects();
        });
        searchInp.addEventListener('blur', scheduleSyncHitRects);
        searchInp.addEventListener('input', () => {
          state.webSearchQuery = searchInp.value;
          const selPos = searchInp.selectionStart;
          renderBubble(winEl);
          const nextInp = winEl.querySelector('#webSearchInput');
          if (nextInp) {
            nextInp.focus();
            if (typeof selPos === 'number') nextInp.setSelectionRange(selPos, selPos);
          }
        });
      }
      winEl.querySelector('#btnWebClearSearch')?.addEventListener('click', () => {
        state.webSearchQuery = '';
        renderBubble(winEl);
      });

      winEl.querySelector('#btnCloseTagBrowser')?.addEventListener('click', () => closeTagArchiveBrowser());
      winEl.querySelector('#btnWebNewFolder')?.addEventListener('click', () => openFolderNameModal());
      winEl.querySelector('#btnWebEmptyNewFolder')?.addEventListener('click', () => openFolderNameModal());
      winEl.querySelector('#btnWebAddSite')?.addEventListener('click', () => openWebsiteFormModal({ defaultFolderId: activeFolder?.id || null }));
      winEl.querySelector('#btnWebEmptyAdd')?.addEventListener('click', () => openWebsiteFormModal({ defaultFolderId: activeFolder?.id || null }));

      const backBtn = winEl.querySelector('#btnWebBack');
      if (backBtn) {
        backBtn.addEventListener('click', () => {
          state.webActiveFolderId = null;
          savedScrollTop = 0;
          renderBubble(winEl);
        });
        backBtn.addEventListener('dragover', ev => { ev.preventDefault(); ev.stopPropagation(); });
        backBtn.addEventListener('drop', ev => { ev.preventDefault(); ev.stopPropagation(); });
      }

      // Bind folder card clicks, right-clicks, folder reordering, and dropping items/URLs onto folders
      winEl.querySelectorAll('.web-folder-card').forEach(card => {
        const fid = card.dataset.folderId;
        const folder = folderMap.get(fid);
        if (!folder) return;

        card.addEventListener('click', () => {
          if (Date.now() - justDraggedAt < 260) return;
          state.webActiveFolderId = fid;
          savedScrollTop = 0;
          renderBubble(winEl);
        });
        card.addEventListener('contextmenu', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          openFolderContextMenu(folder, ev.clientX, ev.clientY);
        });

        card.addEventListener('dragstart', ev => {
          draggingFolderId = fid;
          card.classList.add('web-dragging');
          ev.dataTransfer.effectAllowed = 'move';
          try { ev.dataTransfer.setData('application/x-tuckin-web-folder', fid); } catch {}
        });
        card.addEventListener('dragend', () => {
          draggingFolderId = null;
          justDraggedAt = Date.now();
          card.classList.remove('web-dragging');
          winEl.querySelectorAll('.web-folder-card').forEach(c => c.classList.remove('web-drop-over'));
        });
        card.addEventListener('dragover', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          if (state.dragCardRelPath || state.dragCardRelPaths.length || state.dragTagId) {
            ev.dataTransfer.dropEffect = 'none';
            return;
          }
          if (draggingFolderId && draggingFolderId !== fid) {
            ev.dataTransfer.dropEffect = 'move';
            card.classList.add('web-drop-over');
          } else if (draggingItemId) {
            ev.dataTransfer.dropEffect = 'move';
            card.classList.add('web-drop-over');
          } else {
            ev.dataTransfer.dropEffect = 'copy';
            card.classList.add('web-drop-over');
          }
        });
        card.addEventListener('dragleave', () => card.classList.remove('web-drop-over'));
        card.addEventListener('drop', async ev => {
          ev.preventDefault();
          ev.stopPropagation();
          card.classList.remove('web-drop-over');
          if (state.dragCardRelPath || state.dragCardRelPaths.length || state.dragTagId) return;

          if (draggingFolderId && draggingFolderId !== fid) {
            const curIds = data.folders.map(f => f.id);
            const fromIdx = curIds.indexOf(draggingFolderId);
            const toIdx = curIds.indexOf(fid);
            if (fromIdx !== -1 && toIdx !== -1) {
              curIds.splice(fromIdx, 1);
              curIds.splice(toIdx, 0, draggingFolderId);
              const res = await api.reorderWebsiteFolders(curIds);
              if (res?.ok) applyStoreState(res.state);
              else {
                if (res?.state) applyStoreState(res.state);
                showToast(formatWebError(res, 'webErrSaveFailed'));
              }
            }
            return;
          }
          if (draggingItemId) {
            const res = await api.moveWebsiteItem(draggingItemId, fid);
            if (res?.ok) {
              applyStoreState(res.state);
              showToast(t('webToastMovedSimple', { folder: folder.name }));
            } else {
              if (res?.state) applyStoreState(res.state);
              showToast(formatWebError(res, 'webErrActionFailed'));
            }
            return;
          }

          const parsed = extractDroppedWebUrl(ev.dataTransfer);
          if (parsed.kind === 'url') {
            openWebsiteFormModal({ prefillUrl: parsed.url, defaultFolderId: fid });
          } else {
            showToast(t('webDropFilesOnlyHint'));
          }
        });
      });

      // Bind website icon card clicks, right-clicks, and within-folder drag reorder
      const itemMap = new Map(data.items.map(it => [it.id, it]));
      winEl.querySelectorAll('.web-site-card').forEach(card => {
        const iid = card.dataset.itemId;
        const item = itemMap.get(iid);
        if (!item) return;

        card.addEventListener('click', () => openItemUrlOnce(item));
        card.addEventListener('contextmenu', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          openItemContextMenu(item, ev.clientX, ev.clientY);
        });

        if (activeFolder && !q) {
          card.addEventListener('dragstart', ev => {
            draggingItemId = iid;
            card.classList.add('web-dragging');
            ev.dataTransfer.effectAllowed = 'move';
            try { ev.dataTransfer.setData('application/x-tuckin-web-item', iid); } catch {}
          });
          card.addEventListener('dragend', () => {
            draggingItemId = null;
            justDraggedAt = Date.now();
            card.classList.remove('web-dragging');
            winEl.querySelectorAll('.web-site-card').forEach(c => c.classList.remove('web-drop-over'));
          });
          card.addEventListener('dragover', ev => {
            if (!draggingItemId || draggingItemId === iid) return;
            ev.preventDefault();
            ev.stopPropagation();
            ev.dataTransfer.dropEffect = 'move';
            card.classList.add('web-drop-over');
          });
          card.addEventListener('dragleave', () => card.classList.remove('web-drop-over'));
          card.addEventListener('drop', async ev => {
            if (!draggingItemId || draggingItemId === iid) return;
            ev.preventDefault();
            ev.stopPropagation();
            card.classList.remove('web-drop-over');
            const ids = activeItems.map(x => x.id);
            const fromIdx = ids.indexOf(draggingItemId);
            const toIdx = ids.indexOf(iid);
            if (fromIdx !== -1 && toIdx !== -1) {
              ids.splice(fromIdx, 1);
              ids.splice(toIdx, 0, draggingItemId);
              const res = await api.reorderWebsiteItems(activeFolder.id, ids);
              if (res?.ok) applyStoreState(res.state);
              else {
                if (res?.state) applyStoreState(res.state);
                showToast(formatWebError(res, 'webErrSaveFailed'));
              }
            }
          });
        }
      });

      // Bubble-level strict isolated drop handler (accepts browser URLs, rejects local files without touching disk!)
      winEl.ondragover = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        if (state.dragCardRelPath || state.dragCardRelPaths.length || state.dragTagId) {
          ev.dataTransfer.dropEffect = 'none';
          return;
        }
        if (draggingFolderId || draggingItemId) {
          ev.dataTransfer.dropEffect = 'move';
          return;
        }
        ev.dataTransfer.dropEffect = 'copy';
      };
      winEl.ondragleave = () => {};
      winEl.ondrop = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        if (state.dragCardRelPath || state.dragCardRelPaths.length || state.dragTagId) return;
        if (draggingFolderId || draggingItemId) return;
        const parsed = extractDroppedWebUrl(ev.dataTransfer);
        if (parsed.kind === 'url') {
          openWebsiteFormModal({ prefillUrl: parsed.url, defaultFolderId: activeFolder?.id || null });
        } else {
          showToast(t('webDropFilesOnlyHint'));
        }
      };

      scheduleSyncHitRects();
    }

    return {
      createSidebarRow,
      renderBubble,
      openWebsiteFormModal,
      openFolderNameModal,
      openDeleteFolderModal,
      closeWebsiteModal,
      hasOpenWebsiteModal,
      handleEscape,
      applyStoreState,
      extractDroppedWebUrl,
      formatWebError,
    };
  }

  window.TuckInWebsitesUI = {
    createWebsitesController,
    extractDroppedWebUrl,
    clientPreviewNormalizeUrl,
    clientCanonicalUrlKey,
  };
})();
