/**
 * ============================================================================
 * Vienix Markdown Editor - Word AI Pin & Cream Highlights (Completely Isolated)
 * ============================================================================
 * Two non-invasive Preview modes:
 *  1) Word Pin Mode (Fresh Green Glow):
 *     Tap ANY single word occurrence (any language) in Live Preview ->
 *     anchors strictly to THAT exact occurrence (not other repeated instances
 *     of the same word) and opens a dedicated AI chat for the user's own
 *     reference (NEVER sends/injects the word into the AI prompt).
 *     Persists to the current file ONLY when the user clicks Save inside AI modal.
 *  2) Saved Highlights Mode (Purple Glow):
 *     Highlights ONLY the pinned word occurrences saved for the CURRENT file in
 *     warm cream (#fef7dc / #f7e6b7) without modifying raw Markdown or Edit/WYSIWYG.
 *     Tapping a highlighted word opens its own saved AI chat.
 * ============================================================================
 */
(function () {
  'use strict';

  var PINS_STORAGE_KEY = 'vienix_ai_word_pins_v1';
  var LEGACY_WORD_CHATS_KEY = 'vienix_word_ai_chats';
  var LOCAL_MIRROR_CHAR_LIMIT = 35000;
  var CONTEXT_WINDOW_CHARS = 28;

  var _pinModeActive = false;
  var _highlightModeActive = false;
  var _suspended = { edit: false, pron: false };
  var _editSuspendedPins = { pin: false, highlight: false };
  var _pinsStoreCache = null;
  var _sessionDrafts = Object.create(null); // { [pinId]: { fileKey, pinId, word, normKey, occIndex, prefix, suffix, messages } }
  var _tempPinCounter = 0;
  var _activeTempPin = null;
  var _touchState = null;
  var _lastHandledTouchTs = 0;
  var _previewBound = false;

  // Safe Unicode character classifiers (keep source + flags separate to avoid shared lastIndex collisions)
  // Support internal hyphens/apostrophes (e.g. e-mail, don't) so whole compound words highlight as one unit
  var _wordCharRe = null;
  var _innerJoinerRe = /^[-'\u2019]$/;
  var _wordTokenSource = "[\\p{L}\\p{N}\\p{M}]+(?:[-'\\u2019][\\p{L}\\p{N}\\p{M}]+)*";
  var _wordTokenFlags = 'gu';
  var _wordTokenExtractRe = null;
  var _hasLetterOrDigitRe = null;
  try {
    _wordCharRe = new RegExp('[\\p{L}\\p{N}\\p{M}]', 'u');
    _wordTokenExtractRe = new RegExp('(' + _wordTokenSource + ')', _wordTokenFlags);
    _hasLetterOrDigitRe = new RegExp('[\\p{L}\\p{N}]', 'u');
  } catch (_) {
    _wordCharRe = /[A-Za-z0-9\u00C0-\u024F\u0600-\u06FF_]/;
    _wordTokenSource = "[A-Za-z0-9\\u00C0-\\u024F\\u0600-\\u06FF_]+(?:[-'\\u2019][A-Za-z0-9\\u00C0-\\u024F\\u0600-\\u06FF_]+)*";
    _wordTokenFlags = 'g';
    _wordTokenExtractRe = /([A-Za-z0-9\u00C0-\u024F\u0600-\u06FF_]+(?:[-'\u2019][A-Za-z0-9\u00C0-\u024F\u0600-\u06FF_]+)*)/g;
    _hasLetterOrDigitRe = /[A-Za-z0-9\u00C0-\u024F\u0600-\u06FF]/;
  }

  var EXCLUDED_ANCESTOR_SELECTOR =
    'script, style, noscript, pre, code, a, button, input, select, textarea, ' +
    '.task-checkbox, .vai-saved-audio-card, .diagram-zoom-controls, .code-copy-btn, ' +
    '.image-action-overlay, .image-ai-trigger-btn, .img-resize-handle, ' +
    '.arrow-resizer-toolbar, .image-resizer-toolbar, .table-resizer-toolbar, [data-vienix-table-toolbar], ' +
    '.vienix-embed-wrapper, .word-trans-bubble, .inline-translation-box, .itb-outer-wrapper, ' +
    '.pronunciation-floating-pill, .pronunciation-speaker-btn, .pronunciation-trans-btn, ' +
    '.zen-mode-floating-btn, .ai-context-pill-btn, .wysiwyg-floating-toolbar, ' +
    '.mermaid, .mermaid-wrapper, [contenteditable="false"]';

  var BLOCK_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote, figcaption, pre, div';

  function notifyToast(msg, type, duration) {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, type || 'info', duration || 2200);
    }
  }

  function isWordChar(ch) {
    if (!ch) return false;
    return _wordCharRe.test(ch);
  }

  function normalizeContextChunk(str) {
    return String(str || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ');
  }

  function normalizeWordKey(rawWord) {
    if (!rawWord || typeof rawWord !== 'string') return '';
    var s = rawWord.trim();
    try {
      s = s.normalize('NFC');
    } catch (_) {}
    // Strip Arabic tashkeel / harakat and tatweel
    s = s.replace(/[\u064B-\u065F\u0670\u0640]/g, '');
    _wordTokenExtractRe.lastIndex = 0;
    var m = s.match(_wordTokenExtractRe);
    if (!m || m.length === 0) return '';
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

  function makePinId(normKey) {
    var safePrefix = String(normKey || 'w').replace(/[^a-zA-Z0-9\u0600-\u06FF_-]/g, '').slice(0, 14) || 'w';
    return 'wp_' + safePrefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  }

  function parseStoreRaw(raw) {
    var base = { version: 2, files: {} };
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
    var cleanStore = isPlainObject(store) ? store : { version: 2, files: {} };
    if (!isPlainObject(cleanStore.files)) cleanStore.files = {};
    cleanStore.version = 2;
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

  function normalizePinEntry(rawKey, entry) {
    if (!isPlainObject(entry) || !Array.isArray(entry.messages) || entry.messages.length === 0) return null;
    var norm = normalizeWordKey(entry.normKey || entry.word || rawKey);
    if (!norm) return null;
    var pinId = entry.pinId || rawKey;
    var normalized = {
      pinId: pinId,
      word: (entry.word || norm).trim(),
      normKey: norm,
      occIndex: typeof entry.occIndex === 'number' ? entry.occIndex : 0,
      prefix: typeof entry.prefix === 'string' ? entry.prefix : '',
      suffix: typeof entry.suffix === 'string' ? entry.suffix : '',
      hasAnchorMeta: typeof entry.occIndex === 'number',
      savedAt: entry.savedAt || new Date().toISOString(),
      updatedAt: typeof entry.updatedAt === 'number'
        ? entry.updatedAt
        : (entry.savedAt ? Date.parse(entry.savedAt) || 0 : 0),
      messages: cloneJson(entry.messages)
    };
    if (typeof entry.source === 'string' && entry.source) {
      normalized.source = entry.source;
    }
    if (typeof entry.sentence === 'string' && entry.sentence) {
      normalized.sentence = entry.sentence;
    }
    return normalized;
  }

  function mergeStorePayloads(localRaw, incomingRaw) {
    var localStore = parseStoreRaw(localRaw);
    var cloudStore = parseStoreRaw(incomingRaw);
    var merged = { version: 2, files: {} };

    var copyFileBucket = function (fileKey, bucket) {
      if (!isPlainObject(bucket)) return;
      if (!isPlainObject(merged.files[fileKey])) merged.files[fileKey] = {};
      Object.keys(bucket).forEach(function (entryKey) {
        var normEntry = normalizePinEntry(entryKey, bucket[entryKey]);
        if (!normEntry) return;
        var pid = normEntry.pinId;
        var prev = merged.files[fileKey][pid];
        if (!prev || normEntry.updatedAt >= prev.updatedAt) {
          var rec = {
            pinId: pid,
            word: normEntry.word,
            normKey: normEntry.normKey,
            occIndex: normEntry.occIndex,
            prefix: normEntry.prefix,
            suffix: normEntry.suffix,
            savedAt: normEntry.savedAt,
            updatedAt: normEntry.updatedAt || Date.now(),
            messages: normEntry.messages
          };
          if (normEntry.source) rec.source = normEntry.source;
          if (normEntry.sentence) rec.sentence = normEntry.sentence;
          merged.files[fileKey][pid] = rec;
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

  function getFilePinEntries(fileKey) {
    var map = getFilePinsMap(fileKey);
    var entries = [];
    Object.keys(map).forEach(function (entryKey) {
      var normEntry = normalizePinEntry(entryKey, map[entryKey]);
      if (normEntry) entries.push(normEntry);
    });
    return entries;
  }

  function getSavedPinById(fileKey, pinId) {
    if (!pinId) return null;
    var map = getFilePinsMap(fileKey);
    if (map[pinId]) {
      return normalizePinEntry(pinId, map[pinId]);
    }
    // Fallback lookup by matching pinId field
    var keys = Object.keys(map);
    for (var i = 0; i < keys.length; i++) {
      var item = map[keys[i]];
      if (item && item.pinId === pinId) {
        return normalizePinEntry(keys[i], item);
      }
    }
    return null;
  }

  function buildDraftKey(fileKey, pinId) {
    return (fileKey || '') + '::' + (pinId || '');
  }

  function getSessionDraft(fileKey, pinId) {
    var dk = buildDraftKey(fileKey, pinId);
    var d = _sessionDrafts[dk];
    return (d && Array.isArray(d.messages)) ? d.messages : null;
  }

  function setSessionDraft(fileKey, pinId, msgs, meta) {
    if (!fileKey || !pinId) return;
    var dk = buildDraftKey(fileKey, pinId);
    if (Array.isArray(msgs) && msgs.length > 0) {
      var prev = _sessionDrafts[dk] || {};
      _sessionDrafts[dk] = {
        fileKey: fileKey,
        pinId: pinId,
        word: (meta && meta.word) || prev.word || '',
        normKey: (meta && meta.normKey) || prev.normKey || '',
        occIndex: (meta && typeof meta.occIndex === 'number') ? meta.occIndex : (typeof prev.occIndex === 'number' ? prev.occIndex : 0),
        prefix: (meta && typeof meta.prefix === 'string') ? meta.prefix : (prev.prefix || ''),
        suffix: (meta && typeof meta.suffix === 'string') ? meta.suffix : (prev.suffix || ''),
        messages: cloneJson(msgs)
      };
    } else {
      delete _sessionDrafts[dk];
    }
  }

  function commonSuffixLength(a, b) {
    var max = Math.min(a.length, b.length, CONTEXT_WINDOW_CHARS);
    var count = 0;
    while (count < max && a.charCodeAt(a.length - 1 - count) === b.charCodeAt(b.length - 1 - count)) {
      count++;
    }
    return count;
  }

  function commonPrefixLength(a, b) {
    var max = Math.min(a.length, b.length, CONTEXT_WINDOW_CHARS);
    var count = 0;
    while (count < max && a.charCodeAt(count) === b.charCodeAt(count)) {
      count++;
    }
    return count;
  }

  /**
   * Walks text nodes in container and builds exact per-occurrence candidate descriptors
   * ONLY for the specified target normKeys (or for a single target occurrence query).
   */
  function collectWordOccurrences(container, targetNormKeysSet) {
    if (!container) return [];
    var walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    var nodesInfo = [];
    var node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue) continue;
      var parentEl = node.parentElement;
      if (!parentEl) continue;
      if (parentEl.closest(EXCLUDED_ANCESTOR_SELECTOR)) continue;
      var blockEl = parentEl.closest(BLOCK_SELECTOR) || container;
      nodesInfo.push({ node: node, text: node.nodeValue, blockEl: blockEl });
    }

    var scanRe = new RegExp('(' + _wordTokenSource + ')', _wordTokenFlags);
    var occCounters = Object.create(null);
    var results = [];

    for (var i = 0; i < nodesInfo.length; i++) {
      var info = nodesInfo[i];
      var txt = info.text;
      scanRe.lastIndex = 0;
      var match;
      while ((match = scanRe.exec(txt)) !== null) {
        var token = match[1];
        var norm = normalizeWordKey(token);
        if (!norm) continue;
        if (targetNormKeysSet && !targetNormKeysSet.has(norm)) continue;

        var start = match.index;
        var end = start + token.length;
        var occIdx = occCounters[norm] || 0;
        occCounters[norm] = occIdx + 1;

        // Build clean prefix (last N chars inside same block) & suffix (first N chars inside same block)
        var rawBefore = txt.slice(0, start);
        for (var b = i - 1; b >= 0 && rawBefore.length < CONTEXT_WINDOW_CHARS + 12; b--) {
          if (nodesInfo[b].blockEl !== info.blockEl) break;
          rawBefore = nodesInfo[b].text + rawBefore;
        }
        var normBefore = normalizeContextChunk(rawBefore);
        var prefix = normBefore.slice(-CONTEXT_WINDOW_CHARS);

        var rawAfter = txt.slice(end);
        for (var a = i + 1; a < nodesInfo.length && rawAfter.length < CONTEXT_WINDOW_CHARS + 12; a++) {
          if (nodesInfo[a].blockEl !== info.blockEl) break;
          rawAfter = rawAfter + nodesInfo[a].text;
        }
        var normAfter = normalizeContextChunk(rawAfter);
        var suffix = normAfter.slice(0, CONTEXT_WINDOW_CHARS);

        results.push({
          idx: results.length,
          node: info.node,
          blockEl: info.blockEl,
          start: start,
          end: end,
          token: token,
          normKey: norm,
          occIndex: occIdx,
          prefix: prefix,
          suffix: suffix,
          totalForNorm: 0 // filled below
        });
      }
    }

    for (var r = 0; r < results.length; r++) {
      results[r].totalForNorm = occCounters[results[r].normKey] || 1;
    }
    return results;
  }

  /**
   * 1-to-1 greedy best-match assignment from saved entries to document word candidates.
   * Ensures EVERY saved pin attaches strictly to ONLY its own exact single occurrence!
   */
  function assignPinsToOccurrences(entries, candidates) {
    var candByNorm = Object.create(null);
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (!candByNorm[c.normKey]) candByNorm[c.normKey] = [];
      candByNorm[c.normKey].push(c);
    }

    var pairs = [];
    for (var e = 0; e < entries.length; e++) {
      var entry = entries[e];
      var pool = candByNorm[entry.normKey];
      if (!pool || pool.length === 0) continue;

      for (var p = 0; p < pool.length; p++) {
        var cand = pool[p];
        var prefLen = commonSuffixLength(entry.prefix || '', cand.prefix || '');
        var suffLen = commonPrefixLength(entry.suffix || '', cand.suffix || '');
        var exactWord = cand.token === entry.word ? 1 : 0;
        var exactOcc = cand.occIndex === entry.occIndex ? 1 : 0;
        var bothEmpty = !entry.prefix && !entry.suffix && !cand.prefix && !cand.suffix;

        // Require evidence of true occurrence identity when multiple occurrences or context exist
        var acceptable =
          !entry.hasAnchorMeta ||
          (prefLen >= 2) ||
          (suffLen >= 2) ||
          ((prefLen + suffLen) >= 2) ||
          bothEmpty ||
          (exactOcc === 1 && cand.totalForNorm === 1) ||
          (!entry.prefix && !entry.suffix && exactOcc === 1);

        if (!acceptable) continue;

        var score =
          (prefLen * 120) +
          (suffLen * 120) +
          (exactWord * 40) +
          (exactOcc * 35) -
          (Math.abs(cand.occIndex - (entry.occIndex || 0)) * 0.5);

        pairs.push({
          entryIdx: e,
          candIdx: cand.idx,
          entry: entry,
          cand: cand,
          score: score
        });
      }
    }

    pairs.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return a.candIdx - b.candIdx;
    });

    var usedEntries = Object.create(null);
    var usedCands = Object.create(null);
    var assignments = []; // { entry, cand }
    for (var k = 0; k < pairs.length; k++) {
      var pair = pairs[k];
      if (usedEntries[pair.entryIdx] || usedCands[pair.candIdx]) continue;
      usedEntries[pair.entryIdx] = true;
      usedCands[pair.candIdx] = true;
      assignments.push({ entry: pair.entry, cand: pair.cand });
    }
    return assignments;
  }

  function findMatchingDraftForCandidate(fileKey, cand) {
    if (!fileKey || !cand) return null;
    var best = null;
    var bestScore = -1;
    var keys = Object.keys(_sessionDrafts);
    for (var i = 0; i < keys.length; i++) {
      var d = _sessionDrafts[keys[i]];
      if (!d || d.fileKey !== fileKey || d.normKey !== cand.normKey || !d.messages || d.messages.length === 0) continue;
      var prefLen = commonSuffixLength(d.prefix || '', cand.prefix || '');
      var suffLen = commonPrefixLength(d.suffix || '', cand.suffix || '');
      var exactOcc = d.occIndex === cand.occIndex ? 1 : 0;
      var bothEmpty = !d.prefix && !d.suffix && !cand.prefix && !cand.suffix;
      if (prefLen >= 2 || suffLen >= 2 || bothEmpty || exactOcc === 1) {
        var score = (prefLen * 120) + (suffLen * 120) + (exactOcc * 35);
        if (score > bestScore) {
          bestScore = score;
          best = d;
        }
      }
    }
    return best;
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
    _editSuspendedPins.pin = false;
    _editSuspendedPins.highlight = false;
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

  function loadLegacyWordChatsRaw() {
    var raw = null;
    if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
      raw = window.VienixIDB.getSync(LEGACY_WORD_CHATS_KEY);
    }
    if (raw === null || raw === undefined || raw === '') {
      try { raw = localStorage.getItem(LEGACY_WORD_CHATS_KEY); } catch (_) {}
    }
    if (!raw) return {};
    try {
      var parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return isPlainObject(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function isSingleWordText(rawWord) {
    if (!rawWord || typeof rawWord !== 'string') return false;
    var s = rawWord.trim();
    if (!s || /\s/.test(s)) return false;
    try { s = s.normalize('NFC'); } catch (_) {}
    s = s.replace(/[\u064B-\u065F\u0670\u0640]/g, '');
    _wordTokenExtractRe.lastIndex = 0;
    var m = s.match(_wordTokenExtractRe);
    return !!(m && m.length === 1 && _hasLetterOrDigitRe.test(m[0]));
  }

  function getLegacyWordChatEntries() {
    var store = loadLegacyWordChatsRaw();
    var out = [];
    Object.keys(store).forEach(function (rawKey) {
      var item = store[rawKey];
      if (!isPlainObject(item) || !Array.isArray(item.messages) || item.messages.length === 0) return;
      var wordStr = String(item.word || rawKey || '').trim();
      if (!isSingleWordText(wordStr)) return;
      var norm = normalizeWordKey(wordStr);
      if (!norm) return;
      out.push({
        legacyWordKey: rawKey,
        word: wordStr,
        normKey: norm,
        sentence: typeof item.sentence === 'string' ? item.sentence.trim() : '',
        messages: cloneJson(item.messages),
        isLegacy: true
      });
    });
    return out;
  }

  function getLegacyWordChat(rawWord) {
    if (!rawWord || typeof rawWord !== 'string') return null;
    var store = loadLegacyWordChatsRaw();
    if (isPlainObject(store[rawWord]) && Array.isArray(store[rawWord].messages) && store[rawWord].messages.length > 0) {
      return {
        legacyWordKey: rawWord,
        word: (store[rawWord].word || rawWord).trim(),
        sentence: typeof store[rawWord].sentence === 'string' ? store[rawWord].sentence : '',
        messages: cloneJson(store[rawWord].messages)
      };
    }
    var targetNorm = normalizeWordKey(rawWord);
    if (!targetNorm) return null;
    var keys = Object.keys(store);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var entry = store[k];
      if (!isPlainObject(entry) || !Array.isArray(entry.messages) || entry.messages.length === 0) continue;
      var wordStr = String(entry.word || k || '').trim();
      if (!isSingleWordText(wordStr)) continue;
      if (normalizeWordKey(wordStr) === targetNorm) {
        return {
          legacyWordKey: k,
          word: wordStr,
          sentence: typeof entry.sentence === 'string' ? entry.sentence : '',
          messages: cloneJson(entry.messages)
        };
      }
    }
    return null;
  }

  function removeLegacyWordChatKey(legacyWordKey) {
    if (!legacyWordKey) return false;
    var store = loadLegacyWordChatsRaw();
    if (!Object.prototype.hasOwnProperty.call(store, legacyWordKey)) return false;
    delete store[legacyWordKey];
    try {
      localStorage.setItem(LEGACY_WORD_CHATS_KEY, JSON.stringify(store));
    } catch (_) {}
    if (window.VienixIDB && typeof window.VienixIDB.set === 'function') {
      try { window.VienixIDB.set(LEGACY_WORD_CHATS_KEY, store); } catch (_) {}
    } else if (window.VienixIDB && window.VienixIDB.memoryCache) {
      window.VienixIDB.memoryCache[LEGACY_WORD_CHATS_KEY] = store;
    }
    if (window.VienixDrive && typeof window.VienixDrive.triggerAutoSync === 'function') {
      try { window.VienixDrive.triggerAutoSync(); } catch (_) {}
    }
    if (_highlightModeActive) {
      applySavedPinHighlights();
    }
    return true;
  }

  function assignLegacyWordsToOccurrences(legacyEntries, candidates, claimedCandIdx) {
    if (!legacyEntries || legacyEntries.length === 0 || !candidates || candidates.length === 0) return [];
    var candByNorm = Object.create(null);
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (claimedCandIdx && claimedCandIdx.has(c.idx)) continue;
      if (!candByNorm[c.normKey]) candByNorm[c.normKey] = [];
      candByNorm[c.normKey].push(c);
    }

    var assignments = [];
    for (var e = 0; e < legacyEntries.length; e++) {
      var legacy = legacyEntries[e];
      var pool = (candByNorm[legacy.normKey] || []).filter(function (c) {
        return !claimedCandIdx || !claimedCandIdx.has(c.idx);
      });
      if (pool.length === 0) continue;

      var matched = [];
      var sentNorm = legacy.sentence ? normalizeContextChunk(legacy.sentence).trim().toLocaleLowerCase() : '';
      if (sentNorm && sentNorm.length >= 3) {
        for (var p = 0; p < pool.length; p++) {
          var cand = pool[p];
          var blockTxt = cand.blockEl ? normalizeContextChunk(cand.blockEl.textContent || '').trim().toLocaleLowerCase() : '';
          var ctxTxt = normalizeContextChunk((cand.prefix || '') + cand.token + (cand.suffix || '')).trim().toLocaleLowerCase();
          var blockMatch = !!(blockTxt && blockTxt.length >= 3 && (blockTxt.indexOf(sentNorm) !== -1 || sentNorm.indexOf(blockTxt) !== -1));
          var ctxMatch = !!(ctxTxt && ctxTxt.length >= 5 && sentNorm.indexOf(ctxTxt) !== -1);
          if (blockMatch || ctxMatch) {
            matched.push(cand);
          }
        }
      }

      // If no unique sentence match was found (or sentence was empty), highlight unclaimed matches in current view
      var chosen = matched.length > 0 ? matched : pool;
      for (var k = 0; k < chosen.length; k++) {
        if (claimedCandIdx) claimedCandIdx.add(chosen[k].idx);
        assignments.push({ entry: legacy, cand: chosen[k], isLegacy: true });
      }
    }
    return assignments;
  }

  function applySavedPinHighlights(root) {
    var container = root || document.getElementById('preview-content');
    if (!container) return 0;

    clearSavedPinHighlights(container);

    if (!_highlightModeActive || isHostEditActive() || isHostPronActive()) {
      return 0;
    }

    var fileKey = getActiveFileKey();
    var entries = getFilePinEntries(fileKey);
    var legacyEntries = getLegacyWordChatEntries();
    if (entries.length === 0 && legacyEntries.length === 0) return 0;

    var targetNorms = new Set();
    for (var e = 0; e < entries.length; e++) {
      targetNorms.add(entries[e].normKey);
    }
    for (var l = 0; l < legacyEntries.length; l++) {
      targetNorms.add(legacyEntries[l].normKey);
    }

    var candidates = collectWordOccurrences(container, targetNorms);
    if (candidates.length === 0) return 0;

    var pinAssignments = entries.length > 0 ? assignPinsToOccurrences(entries, candidates) : [];
    var claimedCandIdx = new Set();
    for (var p = 0; p < pinAssignments.length; p++) {
      claimedCandIdx.add(pinAssignments[p].cand.idx);
    }
    var legacyAssignments = legacyEntries.length > 0
      ? assignLegacyWordsToOccurrences(legacyEntries, candidates, claimedCandIdx)
      : [];

    var assignments = pinAssignments.concat(legacyAssignments);
    if (assignments.length === 0) return 0;

    // Group assigned occurrences by textNode (ascending offset order) for safe replacement
    var byNode = new Map();
    for (var a = 0; a < assignments.length; a++) {
      var item = assignments[a];
      var tn = item.cand.node;
      if (!tn || !tn.parentNode) continue;
      if (tn.parentElement && tn.parentElement.closest('.vienix-word-pin-temp')) continue;
      if (!byNode.has(tn)) byNode.set(tn, []);
      byNode.get(tn).push(item);
    }

    var appliedCount = 0;
    byNode.forEach(function (nodeAssignments, tn) {
      nodeAssignments.sort(function (x, y) { return x.cand.start - y.cand.start; });
      var txt = tn.nodeValue || '';
      var lastIdx = 0;
      var frag = document.createDocumentFragment();

      for (var j = 0; j < nodeAssignments.length; j++) {
        var asg = nodeAssignments[j];
        var start = asg.cand.start;
        var end = asg.cand.end;
        if (start < lastIdx || end > txt.length) continue;

        if (start > lastIdx) {
          frag.appendChild(document.createTextNode(txt.slice(lastIdx, start)));
        }

        var mark = document.createElement('span');
        mark.className = 'vienix-word-pin-mark';
        if (asg.isLegacy) {
          mark.setAttribute('data-pin-source', 'legacy-word');
          mark.setAttribute('data-legacy-word-key', asg.entry.legacyWordKey);
        } else {
          mark.setAttribute('data-pin-id', asg.entry.pinId);
          if (asg.entry.source) {
            mark.setAttribute('data-pin-source', asg.entry.source);
          }
        }
        mark.setAttribute('data-pin-key', asg.entry.normKey);
        mark.setAttribute('data-pin-word', asg.cand.token);
        mark.setAttribute('role', 'button');
        mark.setAttribute('tabindex', '0');
        mark.title = 'فتح محادثة الـ AI المحفوظة لكلمة «' + asg.cand.token + '»';
        mark._vienixAnchor = {
          fileKey: fileKey,
          pinId: asg.isLegacy ? null : asg.entry.pinId,
          word: asg.cand.token,
          normKey: asg.cand.normKey,
          occIndex: asg.cand.occIndex,
          prefix: asg.cand.prefix,
          suffix: asg.cand.suffix
        };
        mark.textContent = txt.slice(start, end);
        frag.appendChild(mark);
        appliedCount++;

        lastIdx = end;
      }

      if (lastIdx < txt.length) {
        frag.appendChild(document.createTextNode(txt.slice(lastIdx)));
      }
      if (tn.parentNode) {
        tn.parentNode.replaceChild(frag, tn);
      }
    });
    return appliedCount;
  }

  function findSavedPinForAnchor(anchor) {
    if (!anchor || !anchor.fileKey) return null;
    if (anchor.pinId) {
      var direct = getSavedPinById(anchor.fileKey, anchor.pinId);
      if (direct) return direct;
    }
    var normKey = normalizeWordKey(anchor.normKey || anchor.word);
    if (!normKey) return null;
    var entries = getFilePinEntries(anchor.fileKey).filter(function (en) {
      return en.normKey === normKey;
    });
    if (entries.length === 0) return null;

    var synthCand = {
      idx: 0,
      token: anchor.word || normKey,
      normKey: normKey,
      occIndex: typeof anchor.occIndex === 'number' ? anchor.occIndex : 0,
      prefix: typeof anchor.prefix === 'string' ? anchor.prefix : '',
      suffix: typeof anchor.suffix === 'string' ? anchor.suffix : '',
      totalForNorm: typeof anchor.totalForNorm === 'number' ? anchor.totalForNorm : 2
    };
    var assignments = assignPinsToOccurrences(entries, [synthCand]);
    return assignments.length > 0 ? assignments[0].entry : null;
  }

  /**
   * Resolves exact file/occurrence coordinates for a clicked .pronunciation-word element
   * so Pron AI bubble chats anchor to the exact occurrence just like Word AI Pins.
   */
  function resolveOccurrenceForElement(wordElement, fallbackWord) {
    var container = document.getElementById('preview-content');
    if (!wordElement || !container || !container.contains(wordElement)) return null;

    var targetEl = wordElement;
    if (!targetEl.classList || !targetEl.classList.contains('pronunciation-word')) {
      if (targetEl.classList && targetEl.classList.contains('pronunciation-phrase')) {
        var innerWords = targetEl.querySelectorAll('.pronunciation-word');
        if (innerWords.length === 1) {
          targetEl = innerWords[0];
        } else {
          return null;
        }
      } else {
        return null;
      }
    }

    var rawWord = String(fallbackWord || targetEl.getAttribute('data-word') || targetEl.textContent || '').trim();
    var normKey = normalizeWordKey(rawWord);
    if (!normKey) return null;

    var targetSet = new Set([normKey]);
    var candidates = collectWordOccurrences(container, targetSet);
    var matchedCand = null;
    for (var i = 0; i < candidates.length; i++) {
      if (targetEl.contains(candidates[i].node)) {
        matchedCand = candidates[i];
        break;
      }
    }
    if (!matchedCand) return null;

    var fileKey = getActiveFileKey();
    var matchedPinId = null;
    var entries = getFilePinEntries(fileKey).filter(function (en) {
      return en.normKey === normKey;
    });
    if (entries.length > 0) {
      var assignments = assignPinsToOccurrences(entries, candidates);
      for (var a = 0; a < assignments.length; a++) {
        if (assignments[a].cand.idx === matchedCand.idx) {
          matchedPinId = assignments[a].entry.pinId;
          break;
        }
      }
    }

    return {
      fileKey: fileKey,
      pinId: matchedPinId,
      word: matchedCand.token,
      normKey: matchedCand.normKey,
      occIndex: matchedCand.occIndex,
      prefix: matchedCand.prefix,
      suffix: matchedCand.suffix,
      totalForNorm: matchedCand.totalForNorm
    };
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

    function isInnerJoinerAt(str, pos) {
      return pos > 0 && pos + 1 < str.length &&
        _innerJoinerRe.test(str[pos]) &&
        isWordChar(str[pos - 1]) &&
        isWordChar(str[pos + 1]);
    }

    var idx = Math.max(0, Math.min(offset, text.length));
    if (idx === text.length || (!isWordChar(text[idx]) && !isInnerJoinerAt(text, idx))) {
      if (idx > 0 && (isWordChar(text[idx - 1]) || isInnerJoinerAt(text, idx - 1))) {
        idx = idx - 1;
      } else {
        return null;
      }
    }

    var start = idx;
    var end = idx + 1;
    while (start > 0 && (isWordChar(text[start - 1]) || isInnerJoinerAt(text, start - 1))) start--;
    while (end < text.length && (isWordChar(text[end]) || isInnerJoinerAt(text, end))) end++;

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

    // Resolve this clicked slot's exact occurrence index & prefix/suffix context across container
    var targetSet = new Set([normKey]);
    var candidates = collectWordOccurrences(container, targetSet);
    var matchedCand = null;
    for (var c = 0; c < candidates.length; c++) {
      var item = candidates[c];
      if (item.node === textNode && item.start === start && item.end === end) {
        matchedCand = item;
        break;
      }
    }

    return {
      node: textNode,
      start: start,
      end: end,
      word: word,
      normKey: normKey,
      occIndex: matchedCand ? matchedCand.occIndex : 0,
      prefix: matchedCand ? matchedCand.prefix : '',
      suffix: matchedCand ? matchedCand.suffix : '',
      candidate: matchedCand,
      allCandidatesForNorm: candidates,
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
      var pinSource = existingMark.getAttribute('data-pin-source') || '';
      var pinIdAttr = existingMark.getAttribute('data-pin-id') || '';
      var markKey = existingMark.getAttribute('data-pin-key') || '';
      var markWord = existingMark.getAttribute('data-pin-word') || existingMark.textContent || markKey;
      var savedById = pinIdAttr ? getSavedPinById(fileKey, pinIdAttr) : null;
      var normMark = normalizeWordKey(markKey || markWord);

      if (pinSource === 'legacy-word') {
        var legacyKey = existingMark.getAttribute('data-legacy-word-key') || markWord;
        var legacyEntry = getLegacyWordChat(legacyKey);
        if (legacyEntry && typeof window.openAiChatWithWord === 'function') {
          var legacyAnchor = existingMark._vienixAnchor || {
            fileKey: fileKey,
            pinId: null,
            word: markWord,
            normKey: normMark || normalizeWordKey(legacyEntry.word),
            occIndex: 0,
            prefix: '',
            suffix: ''
          };
          legacyAnchor.fromLegacyHighlight = true;
          legacyAnchor.legacyWordKey = legacyEntry.legacyWordKey;
          window.openAiChatWithWord(legacyEntry.word || markWord, legacyEntry.sentence || '', existingMark, legacyAnchor);
          return true;
        }
      }

      if (savedById && savedById.source === 'pron' && typeof window.openAiChatWithWord === 'function') {
        var pronAnchor = existingMark._vienixAnchor || {
          fileKey: fileKey,
          pinId: savedById.pinId,
          word: savedById.word,
          normKey: savedById.normKey,
          occIndex: savedById.occIndex,
          prefix: savedById.prefix,
          suffix: savedById.suffix
        };
        pronAnchor.pinId = savedById.pinId;
        window.openAiChatWithWord(savedById.word || markWord, savedById.sentence || '', existingMark, pronAnchor);
        return true;
      }

      if (normMark) {
        openPinnedWordChat({
          fileKey: fileKey,
          pinId: savedById ? savedById.pinId : (pinIdAttr || makePinId(normMark)),
          word: markWord,
          normKey: normMark,
          occIndex: savedById ? savedById.occIndex : 0,
          prefix: savedById ? savedById.prefix : '',
          suffix: savedById ? savedById.suffix : '',
          fromSavedHighlight: true
        });
        return true;
      }
    }

    if (!_pinModeActive) return false;

    clearTempPinMark();

    var extracted = extractWordAtPoint(clientX, clientY, targetEl);
    if (!extracted) return false;

    // Check if THIS exact clicked occurrence already belongs to a saved pin in current file!
    var matchedPinId = null;
    var entries = getFilePinEntries(fileKey).filter(function (en) {
      return en.normKey === extracted.normKey;
    });
    if (entries.length > 0 && extracted.allCandidatesForNorm && extracted.allCandidatesForNorm.length > 0 && extracted.candidate) {
      var assignments = assignPinsToOccurrences(entries, extracted.allCandidatesForNorm);
      for (var i = 0; i < assignments.length; i++) {
        if (assignments[i].cand.idx === extracted.candidate.idx) {
          matchedPinId = assignments[i].entry.pinId;
          break;
        }
      }
    }

    // If no saved pin owns this exact occurrence, reuse matching session draft (if any) or allocate new pinId
    if (!matchedPinId && extracted.candidate) {
      var draftMatch = findMatchingDraftForCandidate(fileKey, extracted.candidate);
      if (draftMatch) {
        matchedPinId = draftMatch.pinId;
      }
    }
    var resolvedPinId = matchedPinId || makePinId(extracted.normKey);

    if (matchedPinId) {
      var existingSavedEntry = getSavedPinById(fileKey, matchedPinId);
      if (existingSavedEntry && existingSavedEntry.source === 'pron' && typeof window.openAiChatWithWord === 'function') {
        window.openAiChatWithWord(existingSavedEntry.word || extracted.word, existingSavedEntry.sentence || '', targetEl, {
          fileKey: fileKey,
          pinId: matchedPinId,
          word: existingSavedEntry.word || extracted.word,
          normKey: extracted.normKey,
          occIndex: existingSavedEntry.occIndex,
          prefix: existingSavedEntry.prefix,
          suffix: existingSavedEntry.suffix
        });
        return true;
      }
    }

    var tempId = placeTemporaryPinMark(extracted);
    _activeTempPin = {
      id: tempId,
      pinId: resolvedPinId,
      fileKey: fileKey,
      word: extracted.word,
      normKey: extracted.normKey,
      occIndex: extracted.occIndex,
      prefix: extracted.prefix,
      suffix: extracted.suffix
    };

    openPinnedWordChat({
      fileKey: fileKey,
      pinId: resolvedPinId,
      word: extracted.word,
      normKey: extracted.normKey,
      occIndex: extracted.occIndex,
      prefix: extracted.prefix,
      suffix: extracted.suffix,
      tempPinId: tempId,
      fromSavedHighlight: !!matchedPinId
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
      notifyToast('وضع ربط الكلمات بـ AI مفعّل — انقر على الكلمة المحددة لربطها بمحادثة ✨', 'success', 2400);
    } else {
      _pinModeActive = false;
      _editSuspendedPins.pin = false;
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
      var highlightedCount = applySavedPinHighlights();

      var count = Math.max(getFilePinEntries(getActiveFileKey()).length, highlightedCount || 0);
      if (count > 0) {
        notifyToast('تم تمييز الكلمات المحفوظة في هذا الملف باللون السمني (' + count + ') ✨', 'success', 2300);
      } else {
        notifyToast('لا توجد كلمات محفوظة في هذا الملف بعد — استخدم زر ربط الكلمات الأخضر لحفظ أول كلمة', 'info', 2600);
      }
    } else {
      _highlightModeActive = false;
      _editSuspendedPins.highlight = false;
      clearSavedPinHighlights();
      syncButtons();
      if (!_pinModeActive) {
        clearTempPinMark();
        restoreSuspendedModesIfBothOff();
      }
      notifyToast('تم إخفاء تلوين الكلمات المحفوظة', 'info', 1600);
    }
  }

  function savePinChat(pinCtx, messages) {
    var ctx = isPlainObject(pinCtx) ? pinCtx : {};
    var cleanNorm = normalizeWordKey(ctx.normKey || ctx.word);
    if (!ctx.fileKey || !cleanNorm) {
      return { ok: false, reason: 'invalid-key' };
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return { ok: false, reason: 'empty' };
    }

    var resolvedPinId = ctx.pinId || makePinId(cleanNorm);
    var store = loadStore(true);
    if (!isPlainObject(store.files[ctx.fileKey])) {
      store.files[ctx.fileKey] = {};
    }
    var existingRec = store.files[ctx.fileKey][resolvedPinId];
    var nowIso = new Date().toISOString();
    var entryObj = {
      pinId: resolvedPinId,
      word: (ctx.word || cleanNorm).trim(),
      normKey: cleanNorm,
      occIndex: typeof ctx.occIndex === 'number' ? ctx.occIndex : 0,
      prefix: typeof ctx.prefix === 'string' ? ctx.prefix : '',
      suffix: typeof ctx.suffix === 'string' ? ctx.suffix : '',
      savedAt: nowIso,
      updatedAt: Date.now(),
      messages: cloneJson(messages)
    };
    var resolvedSource = (typeof ctx.source === 'string' && ctx.source)
      ? ctx.source
      : (existingRec && typeof existingRec.source === 'string' ? existingRec.source : '');
    if (resolvedSource) {
      entryObj.source = resolvedSource;
    }
    var resolvedSentence = (typeof ctx.sentence === 'string' && ctx.sentence)
      ? ctx.sentence
      : (existingRec && typeof existingRec.sentence === 'string' ? existingRec.sentence : '');
    if (resolvedSentence) {
      entryObj.sentence = resolvedSentence;
    }
    store.files[ctx.fileKey][resolvedPinId] = entryObj;
    persistStore(store, true);
    setSessionDraft(ctx.fileKey, resolvedPinId, messages, entryObj);

    if (_highlightModeActive) {
      applySavedPinHighlights();
    }
    return { ok: true, pinId: resolvedPinId, normKey: cleanNorm, fileKey: ctx.fileKey };
  }

  function deletePinChat(fileKey, pinId) {
    if (!fileKey || !pinId) return false;
    var store = loadStore(true);
    var bucket = store.files[fileKey];
    if (isPlainObject(bucket)) {
      if (bucket[pinId]) {
        delete bucket[pinId];
      } else {
        Object.keys(bucket).forEach(function (k) {
          if (bucket[k] && bucket[k].pinId === pinId) {
            delete bucket[k];
          }
        });
      }
      if (Object.keys(bucket).length === 0) {
        delete store.files[fileKey];
      }
      persistStore(store, true);
    }
    setSessionDraft(fileKey, pinId, null);
    if (_highlightModeActive) {
      applySavedPinHighlights();
    }
    return true;
  }

  function onExternalModeActivated(sourceName) {
    if (sourceName === 'edit') {
      var hadPin = !!_pinModeActive;
      var hadHighlight = !!_highlightModeActive;
      if (!hadPin && !hadHighlight && !_suspended.edit && !_suspended.pron && !_editSuspendedPins.pin && !_editSuspendedPins.highlight) {
        return;
      }
      if (hadPin || hadHighlight) {
        _editSuspendedPins.pin = hadPin;
        _editSuspendedPins.highlight = hadHighlight;
      }
      _pinModeActive = false;
      _highlightModeActive = false;
      _suspended.edit = false;
      if (!hadPin && !hadHighlight && !_editSuspendedPins.pin && !_editSuspendedPins.highlight) {
        _suspended.pron = false;
      }
      clearTempPinMark();
      clearSavedPinHighlights();
      syncButtons();
      return;
    }

    _editSuspendedPins.pin = false;
    _editSuspendedPins.highlight = false;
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

  function onExternalModeDeactivated(sourceName) {
    if (sourceName !== 'edit') return;
    if (!_editSuspendedPins.pin && !_editSuspendedPins.highlight) return;

    var restorePin = !!_editSuspendedPins.pin;
    var restoreHighlight = !!_editSuspendedPins.highlight;
    _editSuspendedPins.pin = false;
    _editSuspendedPins.highlight = false;

    if (isHostEditActive() || isHostPronActive()) {
      syncButtons();
      return;
    }

    bindPreviewHandlers();
    if (restorePin) {
      _pinModeActive = true;
    }
    if (restoreHighlight) {
      _highlightModeActive = true;
      loadStore(true);
    }
    syncButtons();
    if (_highlightModeActive) {
      applySavedPinHighlights();
    }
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
    if (!e || !e.key || e.key === PINS_STORAGE_KEY || e.key === LEGACY_WORD_CHATS_KEY) {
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
    getSavedPinById: getSavedPinById,
    findSavedPinForAnchor: findSavedPinForAnchor,
    resolveOccurrenceForElement: resolveOccurrenceForElement,
    getLegacyWordChat: getLegacyWordChat,
    removeLegacyWordChatKey: removeLegacyWordChatKey,
    getFilePinsMap: getFilePinsMap,
    getFilePinEntries: getFilePinEntries,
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
    onExternalModeDeactivated: onExternalModeDeactivated,
    onModalClosed: onModalClosed,
    refreshPreviewDecorations: refreshPreviewDecorations,
    clearTempPinMark: clearTempPinMark,
    syncButtons: syncButtons
  };

  window.toggleWordAiPinMode = togglePinMode;
  window.toggleWordAiHighlightsMode = toggleHighlightMode;
})();
