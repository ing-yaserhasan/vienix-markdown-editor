/**
 * Vienix Navigation History Manager (Mobile & SPA Back Button Controller)
 * Keeps browser history in sync with Explorer navigation, file openings,
 * quick previews, editor/preview view modes, reading mode, and all modals/popovers
 * so mobile hardware/gesture Back cleanly steps back through history instead of exiting.
 */
(function () {
  'use strict';

  if (typeof window === 'undefined' || !window.history || typeof window.history.pushState !== 'function') {
    return;
  }
  if (window.VienixNavHistory && window.VienixNavHistory.__initialized) {
    return;
  }

  const EPOCH = 'vn_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  const MAX_FRAMES = 80;

  let frames = [{ idx: 0, kind: 'root' }];
  let browserIdx = 0;
  let logicalIdx = 0;

  let _bootComplete = false;
  let _isRestoring = false;
  let _hasUserInteracted = false;
  let _inWindowResize = false;
  let _resizeTimer = null;
  let _inClassicToggle = false;
  let _openedFileInCurrentExplorer = false;

  let _pendingSyncTimer = null;
  let _pendingTurnResetTimer = null;
  let _turn = null;
  const _expectedSyncTargets = [];
  const _lastOverlayOpen = Object.create(null);

  function getBridge() {
    return window.VienixExplorerNavBridge || null;
  }

  function safePushState(idx) {
    try {
      window.history.pushState({ __vienixNav: true, epoch: EPOCH, idx: idx }, '');
    } catch (_) {}
  }

  function safeReplaceState(idx) {
    try {
      window.history.replaceState({ __vienixNav: true, epoch: EPOCH, idx: idx }, '');
    } catch (_) {}
  }

  function safeHistoryGo(delta) {
    try {
      window.history.go(delta);
    } catch (_) {}
  }

  function ensureTurn() {
    if (!_turn) {
      const bridge = getBridge();
      _turn = {
        explorerWasOpenAtStart: bridge ? bridge.isExplorerOpen() : false,
        explorerOpened: false,
        explorerClosed: false,
        explorerSnapBeforeClose: null,
        fileOpened: false,
        fileOpenedFromPreview: false,
        overlayOpened: false,
        prevViewMode: bridge ? bridge.getViewState().viewMode : null
      };
    }
    if (_pendingTurnResetTimer) clearTimeout(_pendingTurnResetTimer);
    _pendingTurnResetTimer = setTimeout(() => {
      _pendingTurnResetTimer = null;
      _turn = null;
      flushBrowserSync();
    }, 0);
    return _turn;
  }

  function scheduleBrowserSync() {
    if (_pendingSyncTimer) return;
    _pendingSyncTimer = setTimeout(() => {
      _pendingSyncTimer = null;
      flushBrowserSync();
    }, 0);
  }

  function flushBrowserSync() {
    if (_pendingSyncTimer) {
      clearTimeout(_pendingSyncTimer);
      _pendingSyncTimer = null;
    }
    const targetIdx = frames.length ? frames[frames.length - 1].idx : 0;
    logicalIdx = targetIdx;
    const diff = targetIdx - browserIdx;
    if (diff < 0) {
      // Wait for all synchronous UI changes + MutationObservers before rewinding browser history
      _expectedSyncTargets.push(targetIdx);
      browserIdx = targetIdx;
      safeHistoryGo(diff);
    }
  }

  // Table-driven registry of all modals, drawers, popovers, and floating UI overlays
  const isDisplayedFlexOrBlock = (el) => {
    if (!el || !el.isConnected) return false;
    return el.style.display !== 'none' && getComputedStyle(el).display !== 'none';
  };

  const hasActiveClass = (el) => !!(el && el.isConnected && el.classList.contains('active'));
  const hasIsOpenClass = (el) => !!(el && el.isConnected && el.classList.contains('is-open'));

  const OVERLAY_SPECS = [
    {
      key: 'settings-modal',
      elId: 'settings-modal-overlay',
      attrs: ['class'],
      isOpen: hasActiveClass,
      close: () => { if (typeof window.closeSettingsModal === 'function') window.closeSettingsModal(); }
    },
    {
      key: 'book-modal',
      elId: 'book-modal-overlay',
      attrs: ['class'],
      isOpen: hasActiveClass,
      close: () => { if (typeof window.closeBookModal === 'function') window.closeBookModal(); }
    },
    {
      key: 'diff-modal',
      elId: 'diff-modal-overlay',
      attrs: ['class'],
      isOpen: hasActiveClass,
      close: () => { if (typeof window.closeChambersDiffModal === 'function') window.closeChambersDiffModal(); }
    },
    {
      key: 'legal-modal',
      elId: 'legal-modal-overlay',
      attrs: ['class'],
      isOpen: hasActiveClass,
      close: () => { if (typeof window.closeLegalModal === 'function') window.closeLegalModal(); }
    },
    {
      key: 'global-search-modal',
      elId: 'global-search-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeGlobalSearchModal === 'function') window.closeGlobalSearchModal(); }
    },
    {
      key: 'ai-chat-modal',
      elId: 'ai-chat-overlay',
      attrs: ['style', 'class'],
      isOpen: (el) => !!(el && el.isConnected && el.style.display !== 'none' && !el.dataset.vnClosing),
      close: () => { if (typeof window.closeAiChatModal === 'function') window.closeAiChatModal(); }
    },
    {
      key: 'new-folder-modal',
      elId: 'new-folder-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeNewFolderModal === 'function') window.closeNewFolderModal(); }
    },
    {
      key: 'new-file-modal',
      elId: 'new-file-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeNewFileModal === 'function') window.closeNewFileModal(); }
    },
    {
      key: 'rename-file-modal',
      elId: 'rename-file-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeRenameFileModal === 'function') window.closeRenameFileModal(); }
    },
    {
      key: 'new-chamber-modal',
      elId: 'new-chamber-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeNewChamberModal === 'function') window.closeNewChamberModal(); }
    },
    {
      key: 'move-folder-modal',
      elId: 'move-folder-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeMoveFolderModal === 'function') window.closeMoveFolderModal(); }
    },
    {
      key: 'migrate-files-modal',
      elId: 'migrate-files-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeMigrateFilesModal === 'function') window.closeMigrateFilesModal(); }
    },
    {
      key: 'explorer-color-modal',
      elId: 'explorer-color-picker-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeExplorerColorPicker === 'function') window.closeExplorerColorPicker(); }
    },
    {
      key: 'confirm-action-modal',
      elId: 'confirm-action-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeConfirmActionModal === 'function') window.closeConfirmActionModal(); }
    },
    {
      key: 'insert-table-modal',
      elId: 'insert-table-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeInsertTableModal === 'function') window.closeInsertTableModal(); }
    },
    {
      key: 'wysiwyg-link-modal',
      elId: 'wysiwyg-link-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeWysiwygLinkModal === 'function') window.closeWysiwygLinkModal(); }
    },
    {
      key: 'emoji-picker',
      elId: 'emoji-picker-popover',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeEmojiPicker === 'function') window.closeEmojiPicker(); }
    },
    {
      key: 'arrow-picker',
      elId: 'arrow-picker-popover',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeArrowPicker === 'function') window.closeArrowPicker(); }
    },
    {
      key: 'wysiwyg-color-popover',
      elId: 'wysiwyg-color-popover',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeWysiwygColorPopover === 'function') window.closeWysiwygColorPopover(); }
    },
    {
      key: 'chamber-context-menu',
      elId: 'chamber-context-menu',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: (el) => { if (el) el.style.display = 'none'; }
    },
    {
      key: 'folder-context-menu',
      elId: 'folder-context-menu',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: (el) => { if (el) el.style.display = 'none'; }
    },
    {
      key: 'space-context-menu',
      elId: 'space-context-menu',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: (el) => { if (el) el.style.display = 'none'; }
    },
    {
      key: 'space-input-modal',
      elId: 'space-input-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeSpaceInputModal === 'function') window.closeSpaceInputModal(); }
    },
    {
      key: 'move-space-modal',
      elId: 'move-space-modal',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.closeMoveFolderToSpaceModal === 'function') window.closeMoveFolderToSpaceModal(); }
    },
    {
      key: 'explorer-spaces-panel',
      elId: 'explorer-spaces-panel',
      attrs: ['style'],
      isOpen: isDisplayedFlexOrBlock,
      close: () => { if (typeof window.toggleExplorerSpacesPanel === 'function') window.toggleExplorerSpacesPanel(false); }
    },
    {
      key: 'vai-quick-dock',
      elId: 'vai-quick-dock',
      attrs: ['class'],
      lazy: true,
      isOpen: hasIsOpenClass,
      close: () => { if (window.VienixAudioAI && typeof window.VienixAudioAI.closeQuickDock === 'function') window.VienixAudioAI.closeQuickDock(); }
    },
    {
      key: 'vai-coach-overlay',
      elId: 'vai-coach-overlay',
      attrs: ['class'],
      lazy: true,
      isOpen: hasIsOpenClass,
      close: () => { if (window.VienixAudioAI && typeof window.VienixAudioAI.closePronunciationCoach === 'function') window.VienixAudioAI.closePronunciationCoach(); }
    },
    {
      key: 'standalone-ai-modal',
      elId: 'standalone-ai-overlay',
      attrs: ['class'],
      lazy: true,
      isOpen: hasIsOpenClass,
      close: () => { if (window.VienixStandaloneAI && typeof window.VienixStandaloneAI.close === 'function') window.VienixStandaloneAI.close(); }
    },
    {
      key: 'standalone-ai-history',
      elId: 'sai-history-drawer',
      attrs: ['class'],
      lazy: true,
      isOpen: hasIsOpenClass,
      close: () => { if (window.VienixStandaloneAI && typeof window.VienixStandaloneAI.closeHistory === 'function') window.VienixStandaloneAI.closeHistory(); }
    },
    {
      key: 'standalone-ai-settings',
      elId: 'sai-settings-view',
      attrs: ['class'],
      lazy: true,
      isOpen: hasIsOpenClass,
      close: () => { if (window.VienixStandaloneAI && typeof window.VienixStandaloneAI.closeSettings === 'function') window.VienixStandaloneAI.closeSettings(); }
    }
  ];

  const DYNAMIC_BODY_OVERLAYS = [
    {
      key: 'vienix-custom-modal',
      match: (node) => node && node.id === 'vienix-custom-modal-overlay',
      find: () => document.getElementById('vienix-custom-modal-overlay'),
      isOpen: (el) => !!(el && el.isConnected && el.classList.contains('active')),
      close: (el) => {
        if (!el) return;
        const cancelBtn = el.querySelector('#vienix-diff-cancel-btn, #vienix-custom-modal-cancel-btn, .vienix-custom-modal-close');
        if (cancelBtn && typeof cancelBtn.click === 'function') {
          cancelBtn.click();
        }
        if (el.parentNode) el.parentNode.removeChild(el);
      }
    },
    {
      key: 'word-trans-bubble',
      match: (node) => node && node.classList && node.classList.contains('word-translation-bubble'),
      find: () => document.querySelector('.word-translation-bubble'),
      isOpen: (el) => !!(el && el.isConnected),
      close: () => {
        if (typeof window.closeWordTranslationBubble === 'function') {
          window.closeWordTranslationBubble();
        } else {
          const el = document.querySelector('.word-translation-bubble');
          if (el && el.parentNode) el.parentNode.removeChild(el);
        }
      }
    },
    {
      key: 'pron-context-menu',
      match: (node) => node && (node.id === 'active-pronunciation-context-menu' || (node.classList && node.classList.contains('pronunciation-context-menu'))),
      find: () => document.getElementById('active-pronunciation-context-menu'),
      isOpen: (el) => !!(el && el.isConnected),
      close: (el) => { if (el && el.parentNode) el.parentNode.removeChild(el); }
    },
    {
      key: 'ai-disabled-tip',
      match: (node) => node && node.classList && node.classList.contains('itb-ai-disabled-tip'),
      find: () => document.querySelector('.itb-ai-disabled-tip'),
      isOpen: (el) => !!(el && el.isConnected),
      close: (el) => { if (el && el.parentNode) el.parentNode.removeChild(el); }
    }
  ];

  function findSpecByKey(key) {
    return OVERLAY_SPECS.find((s) => s.key === key) || DYNAMIC_BODY_OVERLAYS.find((s) => s.key === key) || null;
  }

  function isFrameStillActiveInDOM(frame) {
    if (!frame) return false;
    if (frame.dismissed) return false;
    if (frame.kind === 'overlay') {
      const spec = findSpecByKey(frame.key);
      if (!spec) return false;
      const el = spec.elId ? document.getElementById(spec.elId) : spec.find();
      return spec.isOpen(el);
    }
    if (frame.kind === 'quick-preview') {
      return !!(window._activePreviewTarget);
    }
    if (frame.kind === 'zen-mode') {
      return document.body.classList.contains('zen-reading-mode');
    }
    return true;
  }

  function syncAllOverlaysNow() {
    if (!_bootComplete || _isRestoring) return;
    OVERLAY_SPECS.forEach((spec) => {
      const el = document.getElementById(spec.elId);
      if (el) {
        handleOverlayStateTransition(spec.key, spec.isOpen(el));
      }
    });
    DYNAMIC_BODY_OVERLAYS.forEach((spec) => {
      const el = spec.find();
      handleOverlayStateTransition(spec.key, spec.isOpen(el));
    });
  }

  // Prunes transient overlays/bubbles at top of stack that already hid via DOM mutation in same turn
  function pruneInactiveTopFrames() {
    syncAllOverlaysNow();
    let poppedAny = false;
    while (frames.length > 1) {
      const top = frames[frames.length - 1];
      if (!isFrameStillActiveInDOM(top)) {
        frames.pop();
        poppedAny = true;
      } else {
        break;
      }
    }
    if (poppedAny) {
      logicalIdx = frames[frames.length - 1].idx;
    }
  }

  function hasUserActivity() {
    if (_hasUserInteracted) return true;
    try {
      return !!(window.navigator && window.navigator.userActivation && window.navigator.userActivation.hasBeenActive);
    } catch (_) {
      return true;
    }
  }

  function pushFrame(frame) {
    if (!_bootComplete || _isRestoring || !hasUserActivity()) return;
    pruneInactiveTopFrames();

    // Reuse slot cleanly when an overlay closed and another opened in the same synchronous turn
    if (logicalIdx < browserIdx) {
      const nextIdx = logicalIdx + 1;
      frame.idx = nextIdx;
      frames.push(frame);
      logicalIdx = nextIdx;
      if (logicalIdx === browserIdx) {
        safeReplaceState(browserIdx);
      } else {
        scheduleBrowserSync();
      }
    } else {
      const nextIdx = browserIdx + 1;
      frame.idx = nextIdx;
      frames.push(frame);
      if (frames.length > MAX_FRAMES) {
        frames = [frames[0]].concat(frames.slice(-(MAX_FRAMES - 1)));
      }
      browserIdx = nextIdx;
      logicalIdx = nextIdx;
      safePushState(nextIdx);
    }
  }

  function dismissMatchingFrame(predicate) {
    if (_isRestoring) return false;
    for (let i = frames.length - 1; i >= 1; i--) {
      if (predicate(frames[i]) && !frames[i].dismissed) {
        if (i === frames.length - 1) {
          frames.pop();
          // Also drop any already-dismissed frames underneath
          while (frames.length > 1 && frames[frames.length - 1].dismissed) {
            frames.pop();
          }
          logicalIdx = frames[frames.length - 1].idx;
          scheduleBrowserSync();
        } else {
          frames[i].dismissed = true;
        }
        return true;
      }
    }
    return false;
  }

  function findLatestActiveFrame(kind) {
    for (let i = frames.length - 1; i >= 1; i--) {
      if (!frames[i].dismissed && frames[i].kind === kind) return frames[i];
    }
    return null;
  }

  function updateLatestExplorerSnapshot(overrideSnap) {
    const bridge = getBridge();
    if (!bridge) return;
    const expFrame = findLatestActiveFrame('explorer');
    if (expFrame) {
      expFrame.snapshot = overrideSnap || bridge.getExplorerSnapshot();
    }
  }

  // Handle DOM overlay state transitions (catches direct style/class mutations AND wrapped closes)
  function handleOverlayStateTransition(key, nowOpen) {
    if (!_bootComplete || _isRestoring) {
      _lastOverlayOpen[key] = nowOpen;
      return;
    }
    const prevOpen = !!_lastOverlayOpen[key];
    if (prevOpen === nowOpen) return;
    _lastOverlayOpen[key] = nowOpen;

    if (nowOpen) {
      const turn = ensureTurn();
      turn.overlayOpened = true;
      // Preserve live Explorer position before opening modal atop Explorer (e.g. Book/Diff from Explorer)
      const bridge = getBridge();
      if (bridge && bridge.isExplorerOpen()) {
        updateLatestExplorerSnapshot(bridge.getExplorerSnapshot());
      }
      pushFrame({ kind: 'overlay', key: key });
    } else {
      dismissMatchingFrame((f) => f.kind === 'overlay' && f.key === key);
    }
  }

  // Undoes one popped history frame when the user presses Back
  function undoFrame(popped, landingFrame) {
    if (!popped || popped.dismissed) return;
    const bridge = getBridge();

    if (popped.kind === 'overlay') {
      const spec = findSpecByKey(popped.key);
      if (spec) {
        const el = spec.elId ? document.getElementById(spec.elId) : spec.find();
        if (spec.isOpen(el)) {
          _lastOverlayOpen[popped.key] = false;
          spec.close(el);
        }
      }
      // If modal was launched directly from Explorer (closing Explorer at launch), restore Explorer
      if (landingFrame && landingFrame.kind === 'explorer' && bridge && !bridge.isExplorerOpen()) {
        bridge.restoreExplorerSnapshot(landingFrame.snapshot);
        _openedFileInCurrentExplorer = false;
      }
      return;
    }

    if (popped.kind === 'quick-preview') {
      if (typeof window.hideFilePreview === 'function') {
        window.hideFilePreview();
      }
      return;
    }

    if (popped.kind === 'zen-mode') {
      if (document.body.classList.contains('zen-reading-mode') && typeof window.toggleZenReadingMode === 'function') {
        window.toggleZenReadingMode();
      }
      return;
    }

    if (popped.kind === 'view-mode') {
      if (typeof window.setViewMode === 'function' && popped.prevMode) {
        window.setViewMode(popped.prevMode);
      }
      return;
    }

    if (popped.kind === 'classic-tab') {
      if (typeof window.setClassicMobileTab === 'function' && popped.prevTab) {
        window.setClassicMobileTab(popped.prevTab);
      }
      return;
    }

    if (popped.kind === 'explorer') {
      if (window._activePreviewTarget && typeof window.hideFilePreview === 'function') {
        window.hideFilePreview();
      }
      if (bridge && bridge.isExplorerOpen() && typeof window.toggleChambersExplorer === 'function') {
        window.toggleChambersExplorer(false);
      }
      _openedFileInCurrentExplorer = false;
      return;
    }

    if (popped.kind === 'space-drill') {
      if (window._activePreviewTarget && typeof window.hideFilePreview === 'function') {
        window.hideFilePreview();
      }
      if (bridge && typeof bridge.restoreSpacePanelLocation === 'function') {
        if (!bridge.isExplorerOpen() && typeof window.toggleChambersExplorer === 'function') {
          window.toggleChambersExplorer(true);
        }
        bridge.restoreSpacePanelLocation(popped.prevSpaceId || null, popped.prevFolderPath || []);
        updateLatestExplorerSnapshot(bridge.getExplorerSnapshot());
      }
      return;
    }

    if (popped.kind === 'doc-view') {
      if (popped.restoredViewMode && typeof window.setViewMode === 'function') {
        window.setViewMode(popped.restoredViewMode);
      }
      if (popped.restoredClassicTab && typeof window.setClassicMobileTab === 'function') {
        window.setClassicMobileTab(popped.restoredClassicTab);
      }
      const explorerLanding = (landingFrame && landingFrame.kind === 'explorer')
        ? landingFrame
        : findLatestActiveFrame('explorer');
      if (explorerLanding && bridge) {
        if (!bridge.isExplorerOpen()) {
          // Mobile: user closed Explorer upon opening file -> bring user straight back to exact Explorer spot
          bridge.restoreExplorerSnapshot(explorerLanding.snapshot);
          _openedFileInCurrentExplorer = false;
          return;
        }
        // Desktop/Drawer stayed open across file clicks -> undo file change while Explorer stays visible
        if (popped.prevDoc && !bridge.sameDoc(bridge.getDocState(), popped.prevDoc)) {
          bridge.restoreDocState(popped.prevDoc);
        }
      }
      return;
    }

    if (popped.kind === 'doc-switch') {
      if (bridge && popped.prevDoc && !bridge.sameDoc(bridge.getDocState(), popped.prevDoc)) {
        bridge.restoreDocState(popped.prevDoc);
      }
    }
  }

  function handlePopState(event) {
    const st = event ? event.state : null;

    if (st && st.__vienixNav && st.epoch === EPOCH && _expectedSyncTargets.length > 0 && st.idx === _expectedSyncTargets[0]) {
      _expectedSyncTargets.shift();
      browserIdx = st.idx;
      return;
    }

    // Foreign state from another session (e.g. page reload); re-anchor root without running stale pops
    if (!st || !st.__vienixNav || st.epoch !== EPOCH) {
      return;
    }

    const targetIdx = typeof st.idx === 'number' ? st.idx : 0;
    browserIdx = targetIdx;

    let targetPos = frames.findIndex((f) => f.idx === targetIdx);
    if (targetPos < 0) {
      targetPos = frames.length - 1;
    }
    if (targetPos >= frames.length - 1) {
      logicalIdx = targetIdx;
      return;
    }

    const poppedList = frames.slice(targetPos + 1).reverse();
    frames = frames.slice(0, targetPos + 1);
    logicalIdx = frames[frames.length - 1].idx;
    const landingFrame = frames[frames.length - 1];

    _isRestoring = true;
    try {
      for (let i = 0; i < poppedList.length; i++) {
        undoFrame(poppedList[i], i === poppedList.length - 1 ? landingFrame : null);
      }
    } finally {
      _isRestoring = false;
    }
  }

  function wrapGlobalFn(name, wrapperBuilder) {
    const orig = window[name];
    if (typeof orig !== 'function' || orig.__vnWrapped) return;
    const wrapped = wrapperBuilder(orig);
    wrapped.__vnWrapped = true;
    window[name] = wrapped;
  }

  function installAppWrappers() {
    const bridge = getBridge();
    if (!bridge) return;

    // 1. Explorer open/close
    wrapGlobalFn('toggleChambersExplorer', (orig) => function () {
      const wasOpen = bridge.isExplorerOpen();
      const snapBefore = wasOpen ? bridge.getExplorerSnapshot() : null;
      const result = orig.apply(this, arguments);
      const nowOpen = bridge.isExplorerOpen();

      if (!_bootComplete || _isRestoring || wasOpen === nowOpen) return result;
      const turn = ensureTurn();

      if (!wasOpen && nowOpen) {
        _openedFileInCurrentExplorer = false;
        turn.explorerOpened = true;
        pushFrame({ kind: 'explorer', snapshot: bridge.getExplorerSnapshot() });
      } else if (wasOpen && !nowOpen) {
        syncAllOverlaysNow();
        updateLatestExplorerSnapshot(snapBefore);
        turn.explorerClosed = true;
        turn.explorerSnapBeforeClose = snapBefore;

        if (turn.fileOpened || turn.overlayOpened) {
          // Keep Explorer frame underneath the opened file or launched modal
          _openedFileInCurrentExplorer = false;
        } else if (_openedFileInCurrentExplorer) {
          // Single-tap (Quick Preview OFF): user opened a file earlier while in Explorer then dismissed drawer to view it
          _openedFileInCurrentExplorer = false;
          const top = frames[frames.length - 1];
          if (!(top && top.kind === 'doc-view' && top.fromExplorer)) {
            pushFrame({
              kind: 'doc-view',
              doc: bridge.getDocState(),
              prevDoc: snapBefore ? snapBefore.doc : null,
              fromExplorer: true,
              restoredViewMode: null
            });
          }
        } else {
          // Closed Explorer manually without opening anything
          while (dismissMatchingFrame((f) => f.kind === 'space-drill')) {}
          dismissMatchingFrame((f) => f.kind === 'overlay' && f.key === 'explorer-spaces-panel');
          dismissMatchingFrame((f) => f.kind === 'quick-preview');
          dismissMatchingFrame((f) => f.kind === 'explorer');
        }
      }
      return result;
    });

    // 1b. White Spaces Panel drill-down navigation (Root Grid <-> Space <-> Subfolders)
    function clearSpaceDrillFrames() {
      while (dismissMatchingFrame((f) => f.kind === 'space-drill')) {}
    }

    function wrapSpaceDrillFn(fnName) {
      wrapGlobalFn(fnName, (orig) => function () {
        const before = (typeof bridge.getSpacePanelLocation === 'function')
          ? bridge.getSpacePanelLocation()
          : { isOpen: false, spaceId: null, folderPath: [] };
        const result = orig.apply(this, arguments);
        const after = (typeof bridge.getSpacePanelLocation === 'function')
          ? bridge.getSpacePanelLocation()
          : { isOpen: false, spaceId: null, folderPath: [] };

        if (!_bootComplete || _isRestoring) return result;
        syncAllOverlaysNow();

        const beforePath = Array.isArray(before.folderPath) ? before.folderPath.join('>') : '';
        const afterPath = Array.isArray(after.folderPath) ? after.folderPath.join('>') : '';
        const changed = (before.spaceId || '') !== (after.spaceId || '') || beforePath !== afterPath;
        if (before.isOpen && after.isOpen && changed) {
          ensureTurn();
          pushFrame({
            kind: 'space-drill',
            prevSpaceId: before.spaceId || null,
            prevFolderPath: Array.isArray(before.folderPath) ? [...before.folderPath] : []
          });
        }
        if (bridge.isExplorerOpen()) {
          updateLatestExplorerSnapshot(bridge.getExplorerSnapshot());
        }
        return result;
      });
    }

    wrapSpaceDrillFn('openSpaceInPanel');
    wrapSpaceDrillFn('openSpaceSubfolder');

    wrapGlobalFn('stepBackInsideSpacesPanel', (orig) => function () {
      const result = orig.apply(this, arguments);
      if (_bootComplete && !_isRestoring && result) {
        ensureTurn();
        syncAllOverlaysNow();
        dismissMatchingFrame((f) => f.kind === 'space-drill');
        if (bridge.isExplorerOpen()) {
          updateLatestExplorerSnapshot(bridge.getExplorerSnapshot());
        }
      }
      return result;
    });

    ['toggleExplorerSpacesPanel', 'switchExplorerSpace', 'promoteSpaceToMainWorkspace'].forEach((fnName) => {
      wrapGlobalFn(fnName, (orig) => function () {
        const result = orig.apply(this, arguments);
        if (_bootComplete && !_isRestoring) {
          const loc = (typeof bridge.getSpacePanelLocation === 'function')
            ? bridge.getSpacePanelLocation()
            : { isOpen: false };
          if (!loc.isOpen) {
            clearSpaceDrillFrames();
            syncAllOverlaysNow();
            if (bridge.isExplorerOpen()) {
              updateLatestExplorerSnapshot(bridge.getExplorerSnapshot());
            }
          }
        }
        return result;
      });
    });

    // 2. Quick Preview show / hide
    wrapGlobalFn('showFilePreview', (orig) => function (targetInfo) {
      const wasOpen = !!window._activePreviewTarget;
      let wrappedInfo = targetInfo;
      if (targetInfo && typeof targetInfo.onOpen === 'function' && !targetInfo.onOpen.__vnOpenHooked) {
        const origOnOpen = targetInfo.onOpen;
        const hookedOnOpen = function () {
          if (_bootComplete && !_isRestoring) {
            const turn = ensureTurn();
            turn.fileOpenedFromPreview = true;
            // Capture Explorer state BEFORE drawer closes
            const expSnap = bridge.isExplorerOpen() ? bridge.getExplorerSnapshot() : null;
            if (expSnap) updateLatestExplorerSnapshot(expSnap);
          }
          return origOnOpen.apply(this, arguments);
        };
        hookedOnOpen.__vnOpenHooked = true;
        wrappedInfo = Object.assign({}, targetInfo, { onOpen: hookedOnOpen });
      }

      const result = orig.call(this, wrappedInfo);
      const nowOpen = !!window._activePreviewTarget;

      if (_bootComplete && !_isRestoring && !wasOpen && nowOpen) {
        ensureTurn();
        pushFrame({ kind: 'quick-preview' });
      }
      return result;
    });

    wrapGlobalFn('hideFilePreview', (orig) => function () {
      const wasOpen = !!window._activePreviewTarget;
      const result = orig.apply(this, arguments);
      const nowOpen = !!window._activePreviewTarget;

      if (_bootComplete && !_isRestoring && wasOpen && !nowOpen) {
        ensureTurn();
        dismissMatchingFrame((f) => f.kind === 'quick-preview');
      }
      return result;
    });

    // 3. Opening a folder file or switching chambers
    function wrapDocSwitchFn(fnName) {
      wrapGlobalFn(fnName, (orig) => function () {
        const prevDoc = bridge.getDocState();
        const wasExplorerOpen = bridge.isExplorerOpen();
        const expSnapBefore = wasExplorerOpen ? bridge.getExplorerSnapshot() : null;
        const prevViewMode = bridge.getViewState().viewMode;

        const result = orig.apply(this, arguments);
        const newDoc = bridge.getDocState();

        if (!_bootComplete || _isRestoring) return result;
        const docChanged = !bridge.sameDoc(prevDoc, newDoc);
        const turn = ensureTurn();

        if (wasExplorerOpen) {
          updateLatestExplorerSnapshot(expSnapBefore);
          if (docChanged || turn.fileOpenedFromPreview || fnName === 'openFolderFileDirectly') {
            _openedFileInCurrentExplorer = true;
            turn.fileOpened = true;
            const top = frames[frames.length - 1];
            const isExistingMobileDocView = top && top.kind === 'doc-view' && top.fromExplorer && (window.innerWidth <= 768 || !docChanged);
            if (isExistingMobileDocView) {
              // Keep single direct Back step to Explorer when previewing/picking files in mobile drawer
              top.doc = newDoc;
            } else {
              pushFrame({
                kind: 'doc-view',
                doc: newDoc,
                prevDoc: prevDoc,
                fromExplorer: true,
                restoredViewMode: null
              });
            }
          }
        } else if (docChanged) {
          turn.fileOpened = true;
          pushFrame({
            kind: 'doc-switch',
            doc: newDoc,
            prevDoc: prevDoc,
            prevViewMode: prevViewMode
          });
        }
        return result;
      });
    }

    wrapDocSwitchFn('openFolderFileDirectly');
    wrapDocSwitchFn('switchChamber');

    // 4. Editor / Preview / Split view mode + Classic mobile tabs + Zen reading mode
    wrapGlobalFn('setViewMode', (orig) => function () {
      const prevMode = bridge.getViewState().viewMode;
      const result = orig.apply(this, arguments);
      const nextMode = bridge.getViewState().viewMode;

      if (!_bootComplete || _isRestoring || _inWindowResize || _inClassicToggle) return result;
      if (prevMode === nextMode) return result;

      const turn = ensureTurn();
      const top = frames[frames.length - 1];
      // Merge double-tap Explorer Preview transition into the same doc-view frame for single-Back return
      if (turn.fileOpened && top && top.kind === 'doc-view' && top.fromExplorer && !top.restoredViewMode) {
        top.restoredViewMode = prevMode;
        return result;
      }

      pushFrame({ kind: 'view-mode', prevMode: prevMode, mode: nextMode });
      return result;
    });

    wrapGlobalFn('setClassicMobileTab', (orig) => function () {
      const prevTab = bridge.getViewState().classicTab;
      const result = orig.apply(this, arguments);
      const nextTab = bridge.getViewState().classicTab;

      if (!_bootComplete || _isRestoring || _inWindowResize || _inClassicToggle) return result;
      if (prevTab !== nextTab) {
        const turn = ensureTurn();
        const top = frames[frames.length - 1];
        if (turn.fileOpened && top && top.kind === 'doc-view' && top.fromExplorer && !top.restoredClassicTab) {
          top.restoredClassicTab = prevTab;
          return result;
        }
        pushFrame({ kind: 'classic-tab', prevTab: prevTab, tab: nextTab });
      }
      return result;
    });

    wrapGlobalFn('toggleClassicMode', (orig) => function () {
      _inClassicToggle = true;
      try {
        return orig.apply(this, arguments);
      } finally {
        _inClassicToggle = false;
      }
    });

    wrapGlobalFn('toggleZenReadingMode', (orig) => function () {
      const wasZen = document.body.classList.contains('zen-reading-mode');
      const result = orig.apply(this, arguments);
      const nowZen = document.body.classList.contains('zen-reading-mode');

      if (!_bootComplete || _isRestoring || wasZen === nowZen) return result;
      ensureTurn();
      if (!wasZen && nowZen) {
        pushFrame({ kind: 'zen-mode' });
      } else {
        dismissMatchingFrame((f) => f.kind === 'zen-mode');
      }
      return result;
    });

    // 5. Instant detection for AI Chat modal close (has 300ms display fade delay)
    wrapGlobalFn('closeAiChatModal', (orig) => function (e) {
      const overlay = document.getElementById('ai-chat-overlay');
      const isBackdropSelf = !e || !e.target || e.target.classList.contains('ai-chat-overlay');
      if (overlay && isBackdropSelf && overlay.style.display !== 'none') {
        // Always mark closing even during _isRestoring so fade-out MutationObserver doesn't re-push
        overlay.dataset.vnClosing = '1';
        if (_bootComplete && !_isRestoring) {
          handleOverlayStateTransition('ai-chat-modal', false);
        }
      }
      return orig.apply(this, arguments);
    });

    ['openAiChatModal', 'openAiChatWithContext', 'openAiChatWithPhrase', 'openAiChatWithWord', 'openAiChatWithImage', 'openAiChatWithWordPin'].forEach((fnName) => {
      wrapGlobalFn(fnName, (orig) => function () {
        const overlay = document.getElementById('ai-chat-overlay');
        if (overlay) delete overlay.dataset.vnClosing;
        const result = orig.apply(this, arguments);
        if (overlay && _bootComplete && !_isRestoring && overlay.style.display !== 'none') {
          handleOverlayStateTransition('ai-chat-modal', true);
        }
        return result;
      });
    });

    // 6. Track live scroll & folder expansions inside Explorer so location snapshot is always exact
    const treeEl = document.getElementById('explorer-tree');
    if (treeEl && !treeEl.dataset.vnScrollTracked) {
      treeEl.dataset.vnScrollTracked = '1';
      let scrollSaveRaf = null;
      treeEl.addEventListener('scroll', () => {
        if (_isRestoring || !bridge.isExplorerOpen()) return;
        if (scrollSaveRaf) return;
        scrollSaveRaf = requestAnimationFrame(() => {
          scrollSaveRaf = null;
          if (bridge.isExplorerOpen()) updateLatestExplorerSnapshot();
        });
      }, { passive: true });
    }

    ['toggleTreeFolder', 'toggleCollapseAllFolders', 'filterExplorerItems', 'clearExplorerSearch'].forEach((fnName) => {
      wrapGlobalFn(fnName, (orig) => function () {
        const result = orig.apply(this, arguments);
        if (_bootComplete && !_isRestoring && bridge.isExplorerOpen()) {
          updateLatestExplorerSnapshot();
        }
        return result;
      });
    });
  }

  function observeOverlayEl(spec, el) {
    if (!el || el.dataset.vnObserved) return;
    el.dataset.vnObserved = '1';
    _lastOverlayOpen[spec.key] = spec.isOpen(el);

    const obs = new MutationObserver(() => {
      const nowOpen = spec.isOpen(el);
      handleOverlayStateTransition(spec.key, nowOpen);
    });
    obs.observe(el, { attributes: true, attributeFilter: spec.attrs });
  }

  function setupObservers() {
    OVERLAY_SPECS.forEach((spec) => {
      const el = document.getElementById(spec.elId);
      if (el) observeOverlayEl(spec, el);
    });

    // Watch document.body for lazily created or dynamically inserted overlays/bubbles
    const bodyObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type !== 'childList') continue;

        for (const node of m.addedNodes) {
          if (!node || node.nodeType !== 1) continue;
          const lazySpec = OVERLAY_SPECS.find((s) => s.lazy && node.id === s.elId);
          if (lazySpec) {
            observeOverlayEl(lazySpec, node);
            handleOverlayStateTransition(lazySpec.key, lazySpec.isOpen(node));
            continue;
          }
          const dynSpec = DYNAMIC_BODY_OVERLAYS.find((s) => s.match(node));
          if (dynSpec) {
            handleOverlayStateTransition(dynSpec.key, dynSpec.isOpen(node));
          }
        }

        for (const node of m.removedNodes) {
          if (!node || node.nodeType !== 1) continue;
          const dynSpec = DYNAMIC_BODY_OVERLAYS.find((s) => s.match(node));
          if (dynSpec) {
            handleOverlayStateTransition(dynSpec.key, false);
          }
        }
      }
    });
    bodyObserver.observe(document.body, { childList: true });
  }

  function init() {
    // Label root entry synchronously so first Back navigation has a valid anchor
    safeReplaceState(0);

    // Track first genuine user gesture so background boot/async init never pollutes Back stack
    const markUserInteracted = () => { _hasUserInteracted = true; };
    ['pointerdown', 'touchstart', 'mousedown', 'keydown', 'click'].forEach((ev) => {
      window.addEventListener(ev, markUserInteracted, { capture: true, passive: true, once: true });
    });

    // Capturing resize guard prevents responsive breakpoint flips from creating synthetic Back entries
    window.addEventListener('resize', () => {
      _inWindowResize = true;
      if (_resizeTimer) clearTimeout(_resizeTimer);
      _resizeTimer = setTimeout(() => { _inWindowResize = false; }, 120);
    }, true);

    window.addEventListener('popstate', handlePopState);

    const startTracking = () => {
      installAppWrappers();
      setupObservers();
      _bootComplete = true;
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        // Allow app initialization (initApplication / initResponsiveMode) to settle first
        setTimeout(startTracking, 0);
      });
    } else {
      startTracking();
    }
  }

  window.VienixNavHistory = {
    __initialized: true,
    markExplorerOpening: function () {
      if (!_bootComplete || _isRestoring) return;
      const turn = ensureTurn();
      turn.fileOpenedFromPreview = true;
      const bridge = getBridge();
      if (bridge && bridge.isExplorerOpen()) {
        updateLatestExplorerSnapshot(bridge.getExplorerSnapshot());
      }
    },
    getStackDebug: function () {
      return {
        epoch: EPOCH,
        browserIdx: browserIdx,
        logicalIdx: logicalIdx,
        frames: frames.map((f) => ({
          idx: f.idx,
          kind: f.kind,
          key: f.key || null,
          fromExplorer: !!f.fromExplorer,
          dismissed: !!f.dismissed,
          scrollTop: f.snapshot ? f.snapshot.scrollTop : undefined
        }))
      };
    }
  };

  init();
})();
