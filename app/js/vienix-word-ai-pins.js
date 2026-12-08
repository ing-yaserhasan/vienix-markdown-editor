/**
 * ============================================================================
 * Vienix Markdown Editor - Word AI Pin & Cream Highlights (Completely Isolated)
 * ============================================================================
 * Two non-invasive Preview modes:
 *  1) Word Pin Mode (Phosphor Glow):
 *     Tap any word (any language) in Live Preview -> visually marks the word
 *     and opens a dedicated AI chat anchored to that word for the user's own
 *     reference (NEVER sends/injects the word into the AI prompt).
 *     Persists to the current file ONLY when the user clicks Save inside AI modal.
 *  2) Saved Highlights Mode (Purple Glow):
 *     Highlights all words saved for the CURRENT file in warm cream (#fef3c7)
 *     without modifying raw Markdown or interfering with Edit/WYSIWYG.
 *     Tapping any highlighted word opens its saved AI chat.
 *
 * Mutual exclusion guarantee:
 *  Activating either mode temporarily suspends both Edit (WYSIWYG) and Pron,
 *  restoring them cleanly once both pin modes are turned off.
 * ============================================================================
 */
(function () {
  'use strict';

  var PINS_STORAGE_KEY = 'vienix_ai_word_pins_v1';
  var LOCAL_MIRROR_CHAR_LIMIT = 250000;

  var _pinModeActive = false;
  var _highlightModeActive = false;
  var _suspended = { edit: false, pron: false };
  var _pinsStoreCache = null;
  var _sessionDrafts = Object.create(null);
  var _tempPinCounter = 0;
  var _activeTempPin = null; // { id, fileKey, word, normKey }
  var _touchState = null;
  var _lastHandledTouchTs = 0;
  var _previewBound = false;

  // Safe Unicode character classifiers (with ES5 fallback if ever needed)
  var _wordCharRe = null;
  var _wordTokenRe = null;
  var _wordTokenSource = '[\\p{L}\\p{N}\\p{M}]+';
  var _wordTokenFlags = 'gu';
  var _hasLetterOrDigitRe = null;
  try {
    _wordCharRe = new RegExp('[\\p{L}\\p{N}\\p{M}]', 'u');
    _wordTokenRe = new RegExp('(' + _wordTokenSource + ')', _wordTokenFlags);
    _hasLetterOrDigitRe = new RegExp('[\\p{L}\\p{N}]', 'u');
  } catch (_) {
    _wordCharRe = /[A-Za-z0-9\u00C0-\u024F\u0600-\u06FF_]/;
    _wordTokenSource = '[A-Za-z0-9\\u00C0-\\u024F\\u0600-\\u06FF_]+';
    _wordTokenFlags = 'g';
    _wordTokenRe = /([A-Za-z0-9\u00C0-\u024F\u0600-\u06FF_]+)/g;
    _hasLetterOrDigitRe = /[A-Za-z0-9\u00C0-\u024F\u0600-\u06FF]/;
  }

  var EXCLUDED_ANCESTOR_SELECTOR =
    'script, style, noscript, pre, code, a, button, input, select, textarea, ' +
    '.task-checkbox, .vai-saved-audio-card, .diagram-zoom-controls, .code-copy-btn, ' +
    '.image-action-overlay, .image-ai-trigger-btn, .img-resize-handle, ' +
    '.arrow-resizer-toolbar, .image-resizer-toolbar, .table-resizer-toolbar, [data-vienix-table-toolbar], ' +
    '.vienix-embed-wrapper, .word-trans-bubble, .inline-translation-box, ' +
    '.pronunciation-floating-pill, .pronunciation-speaker-btn, .pronunciation-trans-btn, ' +
    '.zen-mode-floating-btn, .ai-context-pill-btn, .wysiwyg-floating-toolbar, ' +
    '.mermaid, .mermaid-wrapper, [contenteditable="false"]';

  function notifyToast(msg, type, duration) {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, type || 'info', duration || 2200);
    }
  }

  function isWordChar(ch) {
    if (!ch) return false;
    return _wordCharRe.test(ch);
  }

  function normalizeWordKey(rawWord) {
    if (!rawWord || typeof rawWord !== 'string') return '';
    var s = rawWord.trim();
    try {
      s = s.normalize('NFC');
    } catch (_) {}
    // Strip Arabic tashkeel / harakat and tatweel
    s = s.replace(/[\u064B-\u065F\u0670\u0640]/g, '');
    // Extract inner contiguous word chars if accidental edge punctuation exists
    var m = s.match(_wordTokenRe);
    if (!m || m.length === 0) return '';
    // Use longest token when accidental hyphen/space sneaks in
    var best = m[0];
    for (var i = 1; i < m.length; i++) {
      if (m[i].length > best.length) best = m[i];
    }
    if (!_hasLetterOrDigitRe.test(best)) return '';
    return best.toLocaleLowerCase();
  }

  function isPlainObject(obj) {
    return !!obj && typeof obj === 'object' && !Array.isArray(obj);
  }

  function cloneJson(val) {
    return JSON.parse(JSON.stringify(val));
  }

  function parseStoreRaw(raw) {
    var base = { version: 1, files: {} };
    if (!raw) return base;
    try {
      var parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (isPlainObject(parsed)) {
        if (isPlainObject(parsed.files)) {
          base.files = parsed.files;
        }
        if (typeof parsed.version === 'number') {
          base.version = parsed.version;
        }
      }
    } catch (_) {}
    return base;
  }

  function loadStore(forceRefresh) {
    if (_pinsStoreCache && !forceRefresh) return _pinsStoreCache;
    var raw = null;
    if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
      raw = window.VienixIDB.getSync(PINS_STORAGE_KEY);
    }
    if (!raw) {
      try { raw = localStorage.getItem(PINS_STORAGE_KEY); } catch (_) {}
    }
    _pinsStoreCache = parseStoreRaw(raw);
    return _pinsStoreCache;
  }

  function persistStore(store, triggerDriveSync) {
    var cleanStore = isPlainObject(store) ? store : { version: 1, files: {} };
    if (!isPlainObject(cleanStore.files)) cleanStore.files = {};
    cleanStore.version = 1;
    _pinsStoreCache = cleanStore;

    var serialized = JSON.stringify(cleanStore);
    if (window.VienixIDB && typeof window.VienixIDB.set === 'function') {
      try {
        window.VienixIDB.set(PINS_STORAGE_KEY, serialized);
      } catch (_) {}
    } else if (window.VienixIDB && window.VienixIDB.memoryCache) {
      window.VienixIDB.memoryCache[PINS_STORAGE_KEY] = serialized;
    }

    try {
      if (serialized.length < LOCAL_MIRROR_CHAR_LIMIT) {
        localStorage.setItem(PINS_STORAGE_KEY, serialized);
      } else {
        localStorage.removeItem(PINS_STORAGE_KEY);
      }
    } catch (_) {
      try { localStorage.removeItem(PINS_STORAGE_KEY); } catch (_2) {}
    }

    if (triggerDriveSync !== false && window.VienixDrive && typeof window.VienixDrive.triggerAutoSync === 'function') {
      try { window.VienixDrive.triggerAutoSync(); } catch (_) {}
    }
  }

  function mergeStorePayloads(localRaw, incomingRaw) {
    var localStore = parseStoreRaw(localRaw);
    var cloudStore = parseStoreRaw(incomingRaw);
    var merged = { version: 1, files: {} };

    var copyFileBucket = function (fileKey, bucket) {
      if (!isPlainObject(bucket)) return;
      if (!isPlainObject(merged.files[fileKey])) merged.files[fileKey] = {};
      Object.keys(bucket).forEach(function (wk) {
        var entry = bucket[wk];
        if (!isPlainObject(entry) || !Array.isArray(entry.messages) || entry.messages.length === 0) return;
        var norm = normalizeWordKey(entry.normKey || wk);
        if (!norm) return;
        var prev = merged.files[fileKey][norm];
        var nextTs = typeof entry.updatedAt === 'number'
          ? entry.updatedAt
          : (entry.savedAt ? Date.parse(entry.savedAt) || 0 : 0);
        var prevTs = prev
          ? (typeof prev.updatedAt === 'number' ? prev.updatedAt : (prev.savedAt ? Date.parse(prev.savedAt) || 0 : 0))
          : -1;
        if (!prev || nextTs >= prevTs) {
          merged.files[fileKey][norm] = {
            word: entry.word || wk,
            normKey: norm,
            savedAt: entry.savedAt || new Date().toISOString(),
            updatedAt: nextTs || Date.now(),
            messages: cloneJson(entry.messages)
          };
        }
      });
    };

    Object.keys(localStore.files).forEach(function (fk) { copyFileBucket(fk, localStore.files[fk]); });
    Object.keys(cloudStore.files).forEach(function (fk) { copyFileBucket(fk, cloudStore.files[fk]); });
    return JSON.stringify(merged);
  }

  function getActiveFileKey() {
    if (window._VienixWordPinHost && typeof window._VienixWordPinHost.getActiveFileScopeKey === 'function') {
      try {
        var hostKey = window._VienixWordPinHost.getActiveFileScopeKey();
        if (hostKey) return String(hostKey);
      } catch (_) {}
    }
    try {
      var rawActExp = (window.VienixIDB && typeof window.VienixIDB.getSync === 'function')
        ? (window.VienixIDB.getSync('vienix_active_explorer_file') || localStorage.getItem('vienix_active_explorer_file'))
        : localStorage.getItem('vienix_active_explorer_file');
      var activeCh = parseInt(
        (window.VienixIDB && typeof window.VienixIDB.getSync === 'function'
          ? window.VienixIDB.getSync('vienix_active_chamber')
          : null) || localStorage.getItem('vienix_active_chamber') || '1',
        10
      ) || 1;
      if (activeCh >= 8 && rawActExp) {
        var exp = typeof rawActExp === 'string' ? JSON.parse(rawActExp) : rawActExp;
        if (exp && exp.fileId) return 'file_' + exp.fileId;
      }
      var spaceId = (typeof window.getActiveSpaceId === 'function' ? window.getActiveSpaceId() : 'main') || 'main';
      return 'sp_' + spaceId + '_ch_' + activeCh;
    } catch (_) {
      return 'sp_main_ch_1';
    }
  }

  function getFilePinsMap(fileKey) {
    var key = fileKey || getActiveFileKey();
    var store = loadStore(false);
    var map = store.files[key];
    return isPlainObject(map) ? map : {};
  }

  function getSavedPin(fileKey, wordOrNorm) {
    var norm = normalizeWordKey(wordOrNorm);
    if (!norm) return null;
    var map = getFilePinsMap(fileKey);
    var item = map[norm];
    if (item && Array.isArray(item.messages) && item.messages.length > 0) {
      return item;
    }
    return null;
  }

  function buildDraftKey(fileKey, normKey) {
    return (fileKey || '') + '::' + (normKey || '');
  }

  function getSessionDraft(fileKey, normKey) {
    var dk = buildDraftKey(fileKey, normKey);
    return Array.isArray(_sessionDrafts[dk]) ? _sessionDrafts[dk] : null;
  }

  function setSessionDraft(fileKey, normKey, msgs) {
    if (!fileKey || !normKey) return;
    var dk = buildDraftKey(fileKey, normKey);
    if (Array.isArray(msgs) && msgs.length > 0) {
      _sessionDrafts[dk] = cloneJson(msgs);
    } else {
      delete _sessionDrafts[dk];
    }
  }

  function isHostEditActive() {
    if (window._VienixWordPinHost && typeof window._VienixWordPinHost.isEditActive === 'function') {
      try { return !!window._VienixWordPinHost.isEditActive(); } catch (_) {}
    }
    return document.body.classList.contains('wysiwyg-active');
  }

  function isHostPronActive() {
    if (window._VienixWordPinHost && typeof window._VienixWordPinHost.isPronActive === 'function') {
      try { return !!window._VienixWordPinHost.isPronActive(); } catch (_) {}
    }
    var pronBtn = document.getElementById('btn-preview-header-pron');
    return !!(pronBtn && pronBtn.classList.contains('active'));
  }

  function isHostPronSuspendedByEdit() {
    if (window._VienixWordPinHost && typeof window._VienixWordPinHost.isPronSuspendedByEdit === 'function') {
      try { return !!window._VienixWordPinHost.isPronSuspendedByEdit(); } catch (_) {}
    }
    return !!window._pronWasActiveBeforeEdit;
  }

  function suspendConflictingModes() {
    var wasEdit = isHostEditActive();
    var wasPron = isHostPronActive() || isHostPronSuspendedByEdit();
    if (!_suspended.edit && !_suspended.pron) {
      _suspended.edit = wasEdit;
      _suspended.pron = wasPron;
    } else {
      _suspended.edit = _suspended.edit || wasEdit;
      _suspended.pron = _suspended.pron || wasPron;
    }

    if (!wasEdit && !wasPron) return;

    window._inMutualEditPronSync = true;
    try {
      window._pronWasActiveBeforeEdit = false;
      window._editWasActiveBeforePron = false;

      if (wasEdit && typeof window.toggleWysiwygPreviewMode === 'function') {
        window.toggleWysiwygPreviewMode();
      }
      if (isHostPronActive()) {
        if (typeof window.applySetting === 'function') {
          window.applySetting('pronunciationEnabled', false);
        } else if (typeof window.togglePronunciationQuick === 'function') {
          window.togglePronunciationQuick();
        }
      }
      if (typeof window.updatePronunciationQuickButtons === 'function') {
        window.updatePronunciationQuickButtons();
      }
    } finally {
      window._inMutualEditPronSync = false;
    }
  }

  function restoreSuspendedModesIfBothOff() {
    if (_pinModeActive || _highlightModeActive) return;
    if (!_suspended.edit && !_suspended.pron) return;

    var needEdit = !!_suspended.edit;
    var needPron = !!_suspended.pron;
    _suspended.edit = false;
    _suspended.pron = false;

    window._inMutualEditPronSync = true;
    try {
      if (needEdit && !isHostEditActive() && typeof window.toggleWysiwygPreviewMode === 'function') {
        window.toggleWysiwygPreviewMode();
        window._pronWasActiveBeforeEdit = needPron;
      } else if (needPron && !isHostPronActive()) {
        if (typeof window.applySetting === 'function') {
          window.applySetting('pronunciationEnabled', true);
        } else if (typeof window.togglePronunciationQuick === 'function') {
          window.togglePronunciationQuick();
        }
      }
      if (typeof window.updatePronunciationQuickButtons === 'function') {
        window.updatePronunciationQuickButtons();
      }
    } finally {
      window._inMutualEditPronSync = false;
    }
  }

  function unwrapSpanPreserveText(span) {
    if (!span || !span.parentNode) return;
    var parent = span.parentNode;
    while (span.firstChild) {
      parent.insertBefore(span.firstChild, span);
    }
    parent.removeChild(span);
    try { parent.normalize(); } catch (_) {}
  }

  function clearTempPinMark(root) {
    var container = root || document.getElementById('preview-content');
    if (container) {
      var list = container.querySelectorAll('.vienix-word-pin-temp');
      for (var i = 0; i < list.length; i++) {
        unwrapSpanPreserveText(list[i]);
      }
    }
    _activeTempPin = null;
  }

  function clearSavedPinHighlights(root) {
    var container = root || document.getElementById('preview-content');
    if (!container) return;
    var marks = container.querySelectorAll('.vienix-word-pin-mark');
    for (var i = 0; i < marks.length; i++) {
      unwrapSpanPreserveText(marks[i]);
    }
  }

  function applySavedPinHighlights(root) {
    var container = root || document.getElementById('preview-content');
    if (!container) return;

    clearSavedPinHighlights(container);

    if (!_highlightModeActive || isHostEditActive() || isHostPronActive()) {
      return;
    }

    var fileKey = getActiveFileKey();
    var savedMap = getFilePinsMap(fileKey);
    var savedKeys = Object.keys(savedMap);
    if (savedKeys.length === 0) return;

    var walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    var textNodes = [];
    var node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      var parentEl = node.parentElement;
      if (!parentEl) continue;
      if (parentEl.closest(EXCLUDED_ANCESTOR_SELECTOR)) continue;
      if (parentEl.closest('.vienix-word-pin-mark, .vienix-word-pin-temp')) continue;
      textNodes.push(node);
    }

    var scanRe = new RegExp('(' + _wordTokenSource + ')', _wordTokenFlags);
    for (var i = 0; i < textNodes.length; i++) {
      var tn = textNodes[i];
      var txt = tn.nodeValue;
      scanRe.lastIndex = 0;
      var match;
      var lastIdx = 0;
      var frag = null;

      while ((match = scanRe.exec(txt)) !== null) {
        var token = match[1];
        var norm = normalizeWordKey(token);
        if (!norm || !Object.prototype.hasOwnProperty.call(savedMap, norm)) continue;
        var savedEntry = savedMap[norm];
        if (!savedEntry || !Array.isArray(savedEntry.messages) || savedEntry.messages.length === 0) continue;

        if (!frag) frag = document.createDocumentFragment();
        if (match.index > lastIdx) {
          frag.appendChild(document.createTextNode(txt.slice(lastIdx, match.index)));
        }

        var mark = document.createElement('span');
        mark.className = 'vienix-word-pin-mark';
        mark.setAttribute('data-pin-key', norm);
        mark.setAttribute('data-pin-word', token);
        mark.setAttribute('role', 'button');
        mark.setAttribute('tabindex', '0');
        mark.title = 'فتح محادثة الـ AI المحفوظة لكلمة «' + token + '»';
        mark.textContent = token;
        frag.appendChild(mark);

        lastIdx = match.index + token.length;
      }

      if (frag) {
        if (lastIdx < txt.length) {
          frag.appendChild(document.createTextNode(txt.slice(lastIdx)));
        }
        if (tn.parentNode) {
          tn.parentNode.replaceChild(frag, tn);
        }
      }
    }
  }

  function extractWordAtPoint(clientX, clientY, targetEl) {
    var container = document.getElementById('preview-content');
    if (!container) return null;
    if (targetEl && targetEl.closest && targetEl.closest(EXCLUDED_ANCESTOR_SELECTOR)) {
      return null;
    }

    var textNode = null;
    var offset = 0;

    if (typeof document.caretPositionFromPoint === 'function') {
      try {
        var pos = document.caretPositionFromPoint(clientX, clientY);
        if (pos) {
          textNode = pos.offsetNode;
          offset = pos.offset;
        }
      } catch (_) {}
    } else if (typeof document.caretRangeFromPoint === 'function') {
      try {
        var cr = document.caretRangeFromPoint(clientX, clientY);
        if (cr) {
          textNode = cr.startContainer;
          offset = cr.startOffset;
        }
      } catch (_) {}
    }

    if (!textNode || textNode.nodeType !== 3 || !container.contains(textNode)) {
      return null;
    }
    var parentEl = textNode.parentElement;
    if (parentEl && parentEl.closest(EXCLUDED_ANCESTOR_SELECTOR)) {
      return null;
    }

    var text = textNode.nodeValue || '';
    if (!text) return null;

    var idx = Math.max(0, Math.min(offset, text.length));
    if (idx === text.length || !isWordChar(text[idx])) {
      if (idx > 0 && isWordChar(text[idx - 1])) {
        idx = idx - 1;
      } else {
        return null;
      }
    }

    var start = idx;
    var end = idx + 1;
    while (start > 0 && isWordChar(text[start - 1])) start--;
    while (end < text.length && isWordChar(text[end])) end++;

    var word = text.slice(start, end);
    var normKey = normalizeWordKey(word);
    if (!normKey) return null;

    var range = document.createRange();
    range.setStart(textNode, start);
    range.setEnd(textNode, end);

    // Prevent tapping blank page margins from hitting the nearest line-end word
    var rects = range.getClientRects ? range.getClientRects() : [];
    var hitRect = false;
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (
        r.width > 0 && r.height > 0 &&
        clientX >= r.left - 12 && clientX <= r.right + 12 &&
        clientY >= r.top - 10 && clientY <= r.bottom + 10
      ) {
        hitRect = true;
        break;
      }
    }
    if (!hitRect) return null;

    return {
      node: textNode,
      start: start,
      end: end,
      word: word,
      normKey: normKey,
      range: range
    };
  }

  function placeTemporaryPinMark(extracted) {
    clearTempPinMark();
    if (!extracted || !extracted.range) return null;
    try {
      var tempId = 'vpin_' + (++_tempPinCounter);
      var span = document.createElement('span');
      span.className = 'vienix-word-pin-temp';
      span.setAttribute('data-temp-pin-id', tempId);
      extracted.range.surroundContents(span);
      return tempId;
    } catch (_) {
      return null;
    }
  }

  function openPinnedWordChat(pinCtx) {
    if (!pinCtx || !pinCtx.normKey) return;
    if (typeof window.openAiChatWithWordPin === 'function') {
      window.openAiChatWithWordPin(pinCtx);
    } else {
      notifyToast('شاشة الذكاء الاصطناعي غير جاهزة حالياً', 'warning');
    }
  }

  function handlePreviewInteraction(clientX, clientY, targetEl) {
    if (isHostEditActive() || isHostPronActive()) return false;
    if (!_pinModeActive && !_highlightModeActive) return false;

    var sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      return false;
    }

    var fileKey = getActiveFileKey();
    var existingMark = targetEl && targetEl.closest ? targetEl.closest('.vienix-word-pin-mark') : null;
    if (existingMark) {
      var markKey = existingMark.getAttribute('data-pin-key') || '';
      var markWord = existingMark.getAttribute('data-pin-word') || existingMark.textContent || markKey;
      var normMark = normalizeWordKey(markKey || markWord);
      if (normMark) {
        openPinnedWordChat({
          fileKey: fileKey,
          word: markWord,
          normKey: normMark,
          fromSavedHighlight: true
        });
        return true;
      }
    }

    if (!_pinModeActive) return false;

    var extracted = extractWordAtPoint(clientX, clientY, targetEl);
    if (!extracted) return false;

    var tempId = placeTemporaryPinMark(extracted);
    _activeTempPin = {
      id: tempId,
      fileKey: fileKey,
      word: extracted.word,
      normKey: extracted.normKey
    };

    openPinnedWordChat({
      fileKey: fileKey,
      word: extracted.word,
      normKey: extracted.normKey,
      tempPinId: tempId,
      fromSavedHighlight: false
    });
    return true;
  }

  function bindPreviewHandlers() {
    if (_previewBound) return;
    var previewContent = document.getElementById('preview-content');
    if (!previewContent) return;
    _previewBound = true;

    previewContent.addEventListener('touchstart', function (e) {
      if ((!_pinModeActive && !_highlightModeActive) || isHostEditActive() || isHostPronActive()) {
        _touchState = null;
        return;
      }
      if (!e.touches || e.touches.length !== 1) {
        _touchState = null;
        return;
      }
      _touchState = {
        x: e.touches[0].clientX,
        y: e.touches[0].clientY,
        t: Date.now(),
        target: e.target
      };
    }, { passive: true });

    previewContent.addEventListener('touchend', function (e) {
      if (!_touchState) return;
      var st = _touchState;
      _touchState = null;
      if ((!_pinModeActive && !_highlightModeActive) || isHostEditActive() || isHostPronActive()) return;
      if (!e.changedTouches || e.changedTouches.length !== 1) return;

      var t = e.changedTouches[0];
      var dx = Math.abs(t.clientX - st.x);
      var dy = Math.abs(t.clientY - st.y);
      var dt = Date.now() - st.t;
      if (dx > 8 || dy > 8 || dt > 450) return;

      if (handlePreviewInteraction(t.clientX, t.clientY, st.target || e.target)) {
        _lastHandledTouchTs = Date.now();
        try { e.preventDefault(); } catch (_) {}
      }
    });

    previewContent.addEventListener('click', function (e) {
      if (Date.now() - _lastHandledTouchTs < 600) return;
      if ((!_pinModeActive && !_highlightModeActive) || isHostEditActive() || isHostPronActive()) return;
      handlePreviewInteraction(e.clientX, e.clientY, e.target);
    });

    previewContent.addEventListener('keydown', function (e) {
      if ((!_highlightModeActive && !_pinModeActive) || isHostEditActive() || isHostPronActive()) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var mark = e.target && e.target.closest ? e.target.closest('.vienix-word-pin-mark') : null;
      if (!mark) return;
      e.preventDefault();
      var r = mark.getBoundingClientRect();
      handlePreviewInteraction(r.left + r.width / 2, r.top + r.height / 2, mark);
    });
  }

  function syncButtons() {
    var pinBtns = [
      document.getElementById('btn-preview-header-word-pin'),
      document.getElementById('btn-toggle-word-pin')
    ];
    var hiBtns = [
      document.getElementById('btn-preview-header-word-highlights'),
      document.getElementById('btn-toggle-word-highlights')
    ];

    pinBtns.forEach(function (b) {
      if (!b) return;
      b.classList.toggle('active', _pinModeActive);
      b.setAttribute('aria-pressed', _pinModeActive ? 'true' : 'false');
    });
    hiBtns.forEach(function (b) {
      if (!b) return;
      b.classList.toggle('active', _highlightModeActive);
      b.setAttribute('aria-pressed', _highlightModeActive ? 'true' : 'false');
    });

    document.body.classList.toggle('word-ai-pin-active', _pinModeActive);
    document.body.classList.toggle('word-ai-highlight-active', _highlightModeActive);
  }

  function togglePinMode() {
    bindPreviewHandlers();
    var next = !_pinModeActive;

    if (next) {
      suspendConflictingModes();
      _pinModeActive = true;
      syncButtons();
      if (_highlightModeActive) {
        applySavedPinHighlights();
      }
      notifyToast('وضع ربط الكلمات بـ AI مفعّل — انقر على أي كلمة لربطها بمحادثة ✨', 'success', 2400);
    } else {
      _pinModeActive = false;
      clearTempPinMark();
      syncButtons();
      if (!_highlightModeActive) {
        clearSavedPinHighlights();
        restoreSuspendedModesIfBothOff();
      }
      notifyToast('تم إيقاف وضع ربط الكلمات بـ AI', 'info', 1600);
    }
  }

  function toggleHighlightMode() {
    bindPreviewHandlers();
    var next = !_highlightModeActive;

    if (next) {
      suspendConflictingModes();
      _highlightModeActive = true;
      loadStore(true);
      syncButtons();
      applySavedPinHighlights();

      var count = Object.keys(getFilePinsMap(getActiveFileKey())).length;
      if (count > 0) {
        notifyToast('تم تمييز الكلمات المحفوظة في هذا الملف باللون السمني (' + count + ') ✨', 'success', 2300);
      } else {
        notifyToast('لا توجد كلمات محفوظة في هذا الملف بعد — استخدم زر الربط الفوسفوري لحفظ أول كلمة', 'info', 2600);
      }
    } else {
      _highlightModeActive = false;
      clearSavedPinHighlights();
      syncButtons();
      if (!_pinModeActive) {
        clearTempPinMark();
        restoreSuspendedModesIfBothOff();
      }
      notifyToast('تم إخفاء تلوين الكلمات المحفوظة', 'info', 1600);
    }
  }

  function savePinChat(fileKey, word, normKey, messages) {
    var cleanNorm = normalizeWordKey(normKey || word);
    if (!fileKey || !cleanNorm) {
      return { ok: false, reason: 'invalid-key' };
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return { ok: false, reason: 'empty' };
    }

    var store = loadStore(true);
    if (!isPlainObject(store.files[fileKey])) {
      store.files[fileKey] = {};
    }
    var nowIso = new Date().toISOString();
    store.files[fileKey][cleanNorm] = {
      word: (word || cleanNorm).trim(),
      normKey: cleanNorm,
      savedAt: nowIso,
      updatedAt: Date.now(),
      messages: cloneJson(messages)
    };
    persistStore(store, true);
    setSessionDraft(fileKey, cleanNorm, messages);

    if (_highlightModeActive) {
      applySavedPinHighlights();
    }
    return { ok: true, normKey: cleanNorm, fileKey: fileKey };
  }

  function deletePinChat(fileKey, normKey) {
    var cleanNorm = normalizeWordKey(normKey);
    if (!fileKey || !cleanNorm) return false;
    var store = loadStore(true);
    if (isPlainObject(store.files[fileKey]) && store.files[fileKey][cleanNorm]) {
      delete store.files[fileKey][cleanNorm];
      if (Object.keys(store.files[fileKey]).length === 0) {
        delete store.files[fileKey];
      }
      persistStore(store, true);
    }
    setSessionDraft(fileKey, cleanNorm, null);
    if (_highlightModeActive) {
      applySavedPinHighlights();
    }
    return true;
  }

  function onExternalModeActivated(sourceName) {
    if (!_pinModeActive && !_highlightModeActive && !_suspended.edit && !_suspended.pron) {
      return;
    }
    _pinModeActive = false;
    _highlightModeActive = false;
    _suspended.edit = false;
    _suspended.pron = false;
    clearTempPinMark();
    clearSavedPinHighlights();
    syncButtons();
  }

  function onModalClosed() {
    clearTempPinMark();
    if (_highlightModeActive && !isHostEditActive() && !isHostPronActive()) {
      applySavedPinHighlights();
    }
  }

  function refreshPreviewDecorations(container) {
    bindPreviewHandlers();
    if (_highlightModeActive && !isHostEditActive() && !isHostPronActive()) {
      applySavedPinHighlights(container);
    } else if (container) {
      clearSavedPinHighlights(container);
    }
  }

  function init() {
    bindPreviewHandlers();
    syncButtons();
    loadStore(true);

    if (window.VienixIDB && typeof window.VienixIDB.openDB === 'function') {
      try {
        window.VienixIDB.openDB().then(function () {
          loadStore(true);
          if (_highlightModeActive && !isHostEditActive() && !isHostPronActive()) {
            applySavedPinHighlights();
          }
        });
      } catch (_) {}
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.addEventListener('storage', function (e) {
    if (!e || !e.key || e.key === PINS_STORAGE_KEY) {
      loadStore(true);
      if (_highlightModeActive && !isHostEditActive() && !isHostPronActive()) {
        applySavedPinHighlights();
      }
    }
  });

  window.VienixWordAiPins = {
    STORAGE_KEY: PINS_STORAGE_KEY,
    normalizeWordKey: normalizeWordKey,
    getActiveFileKey: getActiveFileKey,
    getSavedPin: getSavedPin,
    getFilePinsMap: getFilePinsMap,
    getSessionDraft: getSessionDraft,
    setSessionDraft: setSessionDraft,
    savePinChat: savePinChat,
    deletePinChat: deletePinChat,
    mergeStorePayloads: mergeStorePayloads,
    togglePinMode: togglePinMode,
    toggleHighlightMode: toggleHighlightMode,
    isPinModeActive: function () { return _pinModeActive; },
    isHighlightModeActive: function () { return _highlightModeActive; },
    onExternalModeActivated: onExternalModeActivated,
    onModalClosed: onModalClosed,
    refreshPreviewDecorations: refreshPreviewDecorations,
    clearTempPinMark: clearTempPinMark,
    syncButtons: syncButtons
  };

  window.toggleWordAiPinMode = togglePinMode;
  window.toggleWordAiHighlightsMode = toggleHighlightMode;
})();
