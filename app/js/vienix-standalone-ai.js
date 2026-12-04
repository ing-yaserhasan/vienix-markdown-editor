/**
 * ============================================================================
 * Vienix Standalone AI ("إسأل AI" المستقل بالكامل)
 * ----------------------------------------------------------------------------
 * Completely decoupled from Contextual/Document/Phrase/Word/Audio AI:
 *  - Own dedicated UI screen (#standalone-ai-overlay)
 *  - Own isolated memory & multi-session history accessible from its screen
 *  - Own independent API keys, key rotation, model, system prompt, & settings
 *  - Own Gemini request pipeline & AbortController
 * ============================================================================
 */
(function () {
  'use strict';

  var STORAGE_KEYS = {
    ENABLED: 'vienix_standalone_ai_enabled',
    KEYS: 'vienix_standalone_ai_keys',
    KEY_IDX: 'vienix_standalone_ai_key_idx',
    MODEL: 'vienix_standalone_ai_model',
    PREFS: 'vienix_standalone_ai_prefs',
    SESSIONS: 'vienix_standalone_ai_sessions',
    ACTIVE_ID: 'vienix_standalone_ai_active_id',
    BOOTSTRAPPED: 'vienix_standalone_ai_bootstrapped_v1'
  };

  var GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
  var DEFAULT_MODEL = 'gemini-2.5-flash';
  var CANDIDATE_MODELS = [
    'gemini-2.5-flash',
    'gemini-2.0-flash-lite',
    'gemini-2.0-flash',
    'gemini-2.5-flash-lite',
    'gemini-1.5-flash',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite'
  ];

  var MODEL_LABELS = {
    'gemini-2.5-flash': 'Gemini 2.5 Flash',
    'gemini-2.0-flash-lite': 'Gemini 2.0 Flash Lite',
    'gemini-2.0-flash': 'Gemini 2.0 Flash',
    'gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
    'gemini-1.5-flash': 'Gemini 1.5 Flash',
    'gemini-3.8-flash': 'Gemini 3.8 Flash',
    'gemini-3.5-flash-lite': 'Gemini 3.5 Flash Lite'
  };

  var DEFAULT_SYSTEM_PROMPT =
    'أنت مساعد ذكي ومستقل تتحدث العربية بطلاقة ووضوح.\n' +
    'قواعد الإجابة:\n' +
    '1. أجب بدقة وذكاء على قدر السؤال تماماً دون حشو غير مفيد.\n' +
    '2. إذا طلب المستخدم تفصيلاً أو شرحاً موسعاً فقدم شرحاً منظماً وغنياً.\n' +
    '3. ادعم تنسيق Markdown والجداول والأكواد عند الحاجة.\n' +
    '4. تذكّر سياق الرسائل السابقة في هذه المحادثة وابنِ عليها باتساق.';

  var DEFAULT_PREFS = {
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    temperature: 0.65,
    maxTokens: 4096,
    memoryEnabled: true,
    historyLimit: 24
  };

  // Internal runtime state (zero globals shared with #ai-chat-overlay)
  var _sessions = [];
  var _activeSessionId = '';
  var _draftMessages = [];
  var _stagedImages = []; // [{ id, mimeType, base64, dataUrl }]
  var _isLoading = false;
  var _reqSeq = 0;
  var _abortCtrl = null;
  var _slowNetTimer = null;
  var _lastRequestSnapshot = null;
  var _historyOpen = false;
  var _settingsOpen = false;
  var _historySearch = '';
  var _renamingSessionId = null;
  var _confirmClearAll = false;
  var _toastTimer = null;
  var _initialized = false;

  // ── Storage Helpers (VienixIDB + localStorage, isolated under vienix_standalone_ai_*) ──
  function _getStored(key) {
    if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
      var idbVal = window.VienixIDB.getSync(key);
      if (idbVal !== null && idbVal !== undefined) return idbVal;
    }
    try {
      return localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function _setStored(key, value) {
    var strVal = typeof value === 'string' ? value : JSON.stringify(value);
    if (window.VienixIDB && typeof window.VienixIDB.set === 'function') {
      window.VienixIDB.set(key, strVal);
    }
    try {
      if (!window.VienixIDB || !window.VienixIDB.db || strVal.length < 40000) {
        localStorage.setItem(key, strVal);
      } else {
        localStorage.removeItem(key);
      }
    } catch (_) {}
  }

  function _b64e(s) {
    try {
      return btoa(unescape(encodeURIComponent(s)));
    } catch (_) {
      return '';
    }
  }

  function _b64d(s) {
    try {
      return decodeURIComponent(escape(atob(s)));
    } catch (_) {
      return '';
    }
  }

  function _escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function _sanitizeHtml(rawHtml) {
    var tpl = document.createElement('template');
    tpl.innerHTML = rawHtml || '';
    var blocked = tpl.content.querySelectorAll('script, iframe, object, embed, link[rel="import"]');
    for (var i = 0; i < blocked.length; i++) {
      blocked[i].remove();
    }
    var all = tpl.content.querySelectorAll('*');
    for (var j = 0; j < all.length; j++) {
      var el = all[j];
      var attrs = el.attributes;
      for (var k = attrs.length - 1; k >= 0; k--) {
        var name = attrs[k].name.toLowerCase();
        var val = String(attrs[k].value || '').trim();
        if (name.indexOf('on') === 0) {
          el.removeAttribute(attrs[k].name);
        } else if ((name === 'href' || name === 'src') && /^javascript:/i.test(val)) {
          el.removeAttribute(attrs[k].name);
        }
      }
      if (el.tagName === 'A' && el.getAttribute('href')) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
    }
    return tpl.innerHTML;
  }

  function _makeId() {
    return 'sai_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function _formatTimeShort(ts) {
    try {
      return new Date(ts || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (_) {
      return '';
    }
  }

  function _formatSessionDate(isoStr) {
    if (!isoStr) return '';
    try {
      var d = new Date(isoStr);
      var now = new Date();
      var sameDay = d.toDateString() === now.toDateString();
      var timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      if (sameDay) return 'اليوم • ' + timeStr;
      var yest = new Date(now.getTime() - 86400000);
      if (d.toDateString() === yest.toDateString()) return 'أمس • ' + timeStr;
      return d.toLocaleDateString('ar', { month: 'short', day: 'numeric' }) + ' • ' + timeStr;
    } catch (_) {
      return '';
    }
  }

  function _autoTitleFromMessage(text, hasImages) {
    var clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return hasImages ? 'محادثة مع صورة مرفقة' : 'محادثة جديدة';
    return clean.length > 46 ? clean.slice(0, 45).trim() + '…' : clean;
  }

  // ── Standalone Configuration & Persistence ──
  function isEnabled() {
    return _getStored(STORAGE_KEYS.ENABLED) === 'true';
  }

  function setEnabled(v) {
    _setStored(STORAGE_KEYS.ENABLED, v ? 'true' : 'false');
    syncToolbarButton();
    syncSettingsUI();
  }

  function loadKeys() {
    try {
      var raw = _getStored(STORAGE_KEYS.KEYS);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr.map(function (k) { return _b64d(k); }).filter(Boolean);
    } catch (_) {
      return [];
    }
  }

  function saveKeys(keys) {
    var deduped = [];
    (Array.isArray(keys) ? keys : []).forEach(function (k) {
      var trimmed = String(k || '').trim();
      if (trimmed && deduped.indexOf(trimmed) === -1) deduped.push(trimmed);
    });
    var enc = deduped.map(function (k) { return _b64e(k); }).filter(Boolean);
    _setStored(STORAGE_KEYS.KEYS, JSON.stringify(enc));
    renderSettingsKeysList();
    if (!isSettingsOpen()) renderChatMessages();
  }

  function getKeyIndex() {
    var n = parseInt(_getStored(STORAGE_KEYS.KEY_IDX) || '0', 10);
    return isNaN(n) || n < 0 ? 0 : n;
  }

  function setKeyIndex(idx) {
    _setStored(STORAGE_KEYS.KEY_IDX, String(Math.max(0, parseInt(idx, 10) || 0)));
  }

  function loadModel() {
    return _getStored(STORAGE_KEYS.MODEL) || DEFAULT_MODEL;
  }

  function saveModel(m) {
    var next = m || DEFAULT_MODEL;
    _setStored(STORAGE_KEYS.MODEL, next);
    updateHeaderUI();
    syncInlineSettingsValues();
  }

  function loadPrefs() {
    try {
      var raw = _getStored(STORAGE_KEYS.PREFS);
      if (raw) {
        return Object.assign({}, DEFAULT_PREFS, JSON.parse(raw));
      }
    } catch (_) {}
    return Object.assign({}, DEFAULT_PREFS);
  }

  function savePrefs(patch) {
    var next = Object.assign(loadPrefs(), patch || {});
    _setStored(STORAGE_KEYS.PREFS, JSON.stringify(next));
    return next;
  }

  function loadSessionsFromStore() {
    try {
      var raw = _getStored(STORAGE_KEYS.SESSIONS);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function persistSessions() {
    _setStored(STORAGE_KEYS.SESSIONS, JSON.stringify(_sessions));
    updateHeaderUI();
  }

  function persistActiveId(id) {
    _activeSessionId = id || '';
    _setStored(STORAGE_KEYS.ACTIVE_ID, _activeSessionId);
  }

  function getActiveSession() {
    if (!_activeSessionId) return null;
    for (var i = 0; i < _sessions.length; i++) {
      if (_sessions[i] && _sessions[i].id === _activeSessionId) return _sessions[i];
    }
    return null;
  }

  function getCurrentMessages() {
    var s = getActiveSession();
    return s && Array.isArray(s.messages) ? s.messages : _draftMessages;
  }

  // One-time migration on first launch after decoupling so existing users keep their button/key/non-phrase history without ongoing coupling
  function bootstrapOnce() {
    if (_getStored(STORAGE_KEYS.BOOTSTRAPPED) === '1') return;

    try {
      if (_getStored(STORAGE_KEYS.ENABLED) === null) {
        var legacyEnabled = localStorage.getItem('vienix_ai_enabled');
        _setStored(STORAGE_KEYS.ENABLED, legacyEnabled === 'true' ? 'true' : 'false');
      }
      if (_getStored(STORAGE_KEYS.KEYS) === null) {
        var legacyKeysRaw = localStorage.getItem('vienix_ai_keys');
        if (legacyKeysRaw) {
          var parsedKeys = JSON.parse(legacyKeysRaw);
          if (Array.isArray(parsedKeys) && parsedKeys.length > 0) {
            _setStored(STORAGE_KEYS.KEYS, legacyKeysRaw);
          }
        }
      }
      if (_getStored(STORAGE_KEYS.MODEL) === null) {
        var legacyModel = localStorage.getItem('vienix_ai_model');
        if (legacyModel) _setStored(STORAGE_KEYS.MODEL, legacyModel);
      }
      if (_getStored(STORAGE_KEYS.SESSIONS) === null) {
        var legacyHistRaw = localStorage.getItem('vienix_ai_chat_history');
        if (legacyHistRaw) {
          var legacyMsgs = JSON.parse(legacyHistRaw);
          if (Array.isArray(legacyMsgs) && legacyMsgs.length > 0) {
            var firstUser = legacyMsgs.find(function (m) { return m && m.role === 'user' && m.content; });
            var firstText = firstUser ? String(firstUser.content) : '';
            var isPhrasePolluted = firstText.indexOf('اسألك عن العبارة التالية:') === 0;
            if (!isPhrasePolluted) {
              var migratedId = _makeId();
              var nowIso = new Date().toISOString();
              var migratedSessions = [{
                id: migratedId,
                title: _autoTitleFromMessage(firstText, false) || 'محادثة سابقة',
                createdAt: nowIso,
                updatedAt: nowIso,
                pinned: false,
                modelUsed: _getStored(STORAGE_KEYS.MODEL) || DEFAULT_MODEL,
                messages: legacyMsgs.map(function (m) {
                  return {
                    role: m.role === 'model' ? 'model' : 'user',
                    content: String(m.content || ''),
                    time: m.time || '',
                    isError: !!m.isError
                  };
                })
              }];
              _setStored(STORAGE_KEYS.SESSIONS, JSON.stringify(migratedSessions));
              _setStored(STORAGE_KEYS.ACTIVE_ID, migratedId);
            }
          }
        }
      }
    } catch (_) {}

    _setStored(STORAGE_KEYS.BOOTSTRAPPED, '1');
  }

  // ── Toast Helper ──
  function showToast(msg, isErr) {
    var existing = document.getElementById('sai-toast');
    if (existing) existing.remove();
    if (_toastTimer) {
      clearTimeout(_toastTimer);
      _toastTimer = null;
    }
    var el = document.createElement('div');
    el.id = 'sai-toast';
    el.className = 'sai-toast' + (isErr ? ' is-error' : '');
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(function () { el.classList.add('is-visible'); }, 20);
    _toastTimer = setTimeout(function () {
      el.classList.remove('is-visible');
      setTimeout(function () { if (el.parentNode) el.remove(); }, 240);
    }, 2300);
  }

  // ── Self-Contained Gemini REST Client ──
  function _buildConversationContents(messages, currentImages) {
    var prefs = loadPrefs();
    var useMem = prefs.memoryEnabled !== false;
    var cleanMsgs = (messages || []).filter(function (m) {
      return m && !m.isError && (m.content || (m.images && m.images.length));
    });

    if (!cleanMsgs.length) return [];

    if (!useMem) {
      cleanMsgs = [cleanMsgs[cleanMsgs.length - 1]];
    } else if (prefs.historyLimit && prefs.historyLimit !== 'all') {
      var limitNum = parseInt(prefs.historyLimit, 10) || 24;
      if (cleanMsgs.length > limitNum) {
        cleanMsgs = cleanMsgs.slice(cleanMsgs.length - limitNum);
      }
    }

    var contents = [];
    cleanMsgs.forEach(function (m, idx) {
      var role = m.role === 'model' ? 'model' : 'user';
      var isLast = idx === cleanMsgs.length - 1;
      var parts = [];
      if (m.content) {
        parts.push({ text: String(m.content) });
      }
      if (isLast && role === 'user' && Array.isArray(currentImages) && currentImages.length) {
        currentImages.forEach(function (img) {
          if (img && img.base64) {
            parts.push({
              inline_data: {
                mime_type: img.mimeType || 'image/jpeg',
                data: img.base64
              }
            });
          }
        });
      }
      if (!parts.length) parts.push({ text: ' ' });

      var prev = contents.length ? contents[contents.length - 1] : null;
      if (prev && prev.role === role) {
        parts.forEach(function (p) { prev.parts.push(p); });
      } else {
        contents.push({ role: role, parts: parts });
      }
    });

    if (contents.length && contents[0].role !== 'user') {
      contents.shift();
    }
    return contents;
  }

  function _callGeminiStandalone(contents, opts) {
    opts = opts || {};
    var keys = loadKeys();
    if (!keys.length) {
      return Promise.reject(new Error('يرجى إضافة مفتاح Gemini API من إعدادات «إسأل AI» المستقلة أولاً'));
    }

    var prefs = loadPrefs();
    var preferredModel = loadModel() || DEFAULT_MODEL;
    var modelsToTry = [preferredModel].concat(CANDIDATE_MODELS.filter(function (m) { return m !== preferredModel; }));
    var totalKeys = keys.length;
    var startIdx = getKeyIndex() % totalKeys;
    var lastErr = null;

    var payloadBody = {
      contents: contents,
      generationConfig: {
        temperature: typeof prefs.temperature === 'number' ? prefs.temperature : 0.65,
        maxOutputTokens: prefs.maxTokens || 4096
      }
    };
    var sysText = String(prefs.systemPrompt || DEFAULT_SYSTEM_PROMPT).trim();
    if (sysText) {
      payloadBody.systemInstruction = { parts: [{ text: sysText }] };
    }

    function tryKey(keyAttempt) {
      if (keyAttempt >= totalKeys) {
        return Promise.reject(lastErr || new Error('تعذر إتمام الطلب عبر كافة مفاتيح ونماذج «إسأل AI»'));
      }
      var ki = (startIdx + keyAttempt) % totalKeys;
      var apiKey = keys[ki];
      if (!apiKey) return tryKey(keyAttempt + 1);
      setKeyIndex(ki);

      function tryModel(modelIdx) {
        if (modelIdx >= modelsToTry.length) return tryKey(keyAttempt + 1);
        var model = modelsToTry[modelIdx];
        var url = GEMINI_API_BASE + '/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey.trim());

        return fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: opts.signal,
          body: JSON.stringify(payloadBody)
        }).then(function (res) {
          if (res.status === 429 || res.status === 403) {
            lastErr = new Error('المفتاح رقم ' + (ki + 1) + ' استنفد الحصة أو مرفوض (' + res.status + ')');
            return tryKey(keyAttempt + 1);
          }
          if (!res.ok) {
            return res.json().catch(function () { return {}; }).then(function (errData) {
              var errMsg = (errData.error && errData.error.message) || ('خطأ HTTP ' + res.status);
              if (res.status === 404 || errMsg.toLowerCase().indexOf('not found') !== -1) {
                lastErr = new Error(errMsg);
                return tryModel(modelIdx + 1);
              }
              throw new Error(errMsg);
            });
          }
          return res.json().then(function (data) {
            var cand = data && data.candidates && data.candidates[0];
            var parts = cand && cand.content && cand.content.parts;
            var replyText = Array.isArray(parts)
              ? parts.map(function (p) { return p && p.text ? p.text : ''; }).join('')
              : '';
            if (!replyText.trim()) throw new Error('استجابة فارغة من النموذج');
            return { text: replyText, modelUsed: model };
          });
        }).catch(function (err) {
          if (err && err.name === 'AbortError') throw new Error('تم إيقاف الطلب.');
          lastErr = err;
          if (opts.signal && opts.signal.aborted) throw new Error('تم إيقاف الطلب.');
          return tryModel(modelIdx + 1);
        });
      }

      return tryModel(0);
    }

    return tryKey(0);
  }

  // ── DOM Construction (Lazy Self-Contained Overlay) ──
  function ensureDOM() {
    if (document.getElementById('standalone-ai-overlay')) return;

    var modelOptionsHtml = CANDIDATE_MODELS.map(function (m) {
      return '<option value="' + m + '">' + _escapeHtml(MODEL_LABELS[m] || m) + '</option>';
    }).join('');

    var overlay = document.createElement('div');
    overlay.id = 'standalone-ai-overlay';
    overlay.className = 'sai-overlay';
    overlay.innerHTML =
      '<div class="sai-shell" id="sai-shell" role="dialog" aria-modal="true" aria-labelledby="sai-header-title">' +
        '<!-- Header -->' +
        '<div class="sai-header">' +
          '<div class="sai-header-group">' +
            '<button type="button" class="sai-hdr-btn" id="sai-btn-history" title="السجل والذاكرة الخاصة بـ إسأل AI">' +
              '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                '<circle cx="12" cy="12" r="9"></circle>' +
                '<polyline points="12 7 12 12 15.5 14"></polyline>' +
              '</svg>' +
              '<span>السجل</span>' +
              '<span class="sai-history-count" id="sai-history-count">0</span>' +
            '</button>' +
            '<button type="button" class="sai-hdr-btn sai-btn-new" id="sai-btn-new-chat" title="محادثة جديدة مستقلة">' +
              '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">' +
                '<line x1="12" y1="5" x2="12" y2="19"></line>' +
                '<line x1="5" y1="12" x2="19" y2="12"></line>' +
              '</svg>' +
              '<span class="sai-btn-label">محادثة جديدة</span>' +
            '</button>' +
          '</div>' +

          '<div class="sai-header-center">' +
            '<div class="sai-title-row">' +
              '<h3 class="sai-title" id="sai-header-title">إسأل AI</h3>' +
            '</div>' +
            '<div class="sai-session-meta">' +
              '<button type="button" class="sai-model-pill" id="sai-model-badge" title="تغيير النموذج أو فتح الإعدادات">Gemini 2.5 Flash</button>' +
            '</div>' +
          '</div>' +

          '<div class="sai-header-group">' +
            '<button type="button" class="sai-hdr-btn is-icon-only" id="sai-btn-settings" title="إعدادات إسأل AI المستقلة" aria-label="الإعدادات">' +
              '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                '<circle cx="12" cy="12" r="3"></circle>' +
                '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>' +
              '</svg>' +
            '</button>' +
            '<button type="button" class="sai-hdr-btn is-icon-only" id="sai-btn-close" title="إغلاق" aria-label="إغلاق">✕</button>' +
          '</div>' +
        '</div>' +

        '<!-- Main Body -->' +
        '<div class="sai-main">' +
          '<div class="sai-chat-view" id="sai-chat-view">' +
            '<div class="sai-chat-body" id="sai-chat-body"></div>' +
            '<div class="sai-staged-strip" id="sai-staged-strip"></div>' +
            '<div class="sai-input-bar">' +
              '<button type="button" class="sai-attach-btn" id="sai-attach-img-btn" title="إرفاق صورة للسؤال">' +
                '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                  '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>' +
                  '<circle cx="8.5" cy="8.5" r="1.5"></circle>' +
                  '<polyline points="21 15 16 10 5 21"></polyline>' +
                '</svg>' +
              '</button>' +
              '<input type="file" id="sai-img-file-input" accept="image/*" multiple style="display:none;">' +
              '<textarea id="sai-input" class="sai-input" rows="1" placeholder="اسأل أي سؤال هنا..."></textarea>' +
              '<button type="button" class="sai-send-btn" id="sai-send-btn" title="إرسال">' +
                '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
                  '<line x1="22" y1="2" x2="11" y2="13"></line>' +
                  '<polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>' +
                '</svg>' +
              '</button>' +
            '</div>' +
          '</div>' +

          '<!-- Independent Inline Settings Sub-View -->' +
          '<div class="sai-settings-view" id="sai-settings-view">' +
            '<div class="sai-settings-topbar">' +
              '<h4>⚙️ إعدادات «إسأل AI» المستقل</h4>' +
              '<button type="button" class="sai-mini-btn is-primary" id="sai-settings-back-btn">↩ العودة للمحادثة</button>' +
            '</div>' +

            '<div class="sai-settings-card">' +
              '<h5>🔑 مفاتيح Gemini API الخاصة بـ «إسأل AI»</h5>' +
              '<p class="sai-hint">هذه المفاتيح خاصة ومستقلة تماماً عن مفاتيح AI المستخدمة في المستندات والكلمات والصوتيات.</p>' +
              '<div class="sai-field-row">' +
                '<input type="password" class="sai-field-input" id="sai-settings-new-key" placeholder="AIza... أدخل مفتاح Gemini API خاص">' +
                '<button type="button" class="sai-mini-btn" id="sai-settings-toggle-key-vis" title="إظهار/إخفاء">👁️</button>' +
                '<button type="button" class="sai-mini-btn is-primary" id="sai-settings-add-key">＋ إضافة</button>' +
                '<button type="button" class="sai-mini-btn" id="sai-settings-test-key">✓ اختبار</button>' +
              '</div>' +
              '<div class="sai-key-list" id="sai-settings-keys-list"></div>' +
              '<div id="sai-import-legacy-wrap" style="display:none;">' +
                '<button type="button" class="sai-mini-btn" id="sai-settings-import-legacy-keys">📋 استيراد نسخة من مفاتيح إعدادات المحرر</button>' +
              '</div>' +
            '</div>' +

            '<div class="sai-settings-card">' +
              '<h5>🧠 النموذج والذاكرة</h5>' +
              '<label class="sai-hint" for="sai-settings-model">نموذج Gemini الخاص بـ «إسأل AI»</label>' +
              '<select class="sai-field-select" id="sai-settings-model">' + modelOptionsHtml + '</select>' +
              '<div class="sai-switch-row">' +
                '<span class="sai-hint" style="color:inherit; font-weight:600;">تذكّر سياق الرسائل السابقة داخل كل محادثة</span>' +
                '<input type="checkbox" id="sai-settings-memory-enabled">' +
              '</div>' +
              '<label class="sai-hint" for="sai-settings-history-limit">عدد الرسائل المرسلة كذاكرة في كل طلب</label>' +
              '<select class="sai-field-select" id="sai-settings-history-limit">' +
                '<option value="12">آخر 12 رسالة (اقتصادي وسريع)</option>' +
                '<option value="24">آخر 24 رسالة (متوازن - افتراضي)</option>' +
                '<option value="50">آخر 50 رسالة (ذاكرة طويلة)</option>' +
                '<option value="all">كامل المحادثة</option>' +
              '</select>' +
              '<label class="sai-hint" for="sai-settings-temp">أسلوب الإجابة (Temperature)</label>' +
              '<select class="sai-field-select" id="sai-settings-temp">' +
                '<option value="0.3">دقيق ومباشر (0.3)</option>' +
                '<option value="0.65">متوازن (0.65 - افتراضي)</option>' +
                '<option value="0.95">إبداعي ومتنوع (0.95)</option>' +
              '</select>' +
            '</div>' +

            '<div class="sai-settings-card">' +
              '<h5>🎭 التعليمات المخصصة (System Prompt)</h5>' +
              '<textarea class="sai-field-textarea" id="sai-settings-system-prompt"></textarea>' +
              '<div class="sai-field-row">' +
                '<button type="button" class="sai-mini-btn" id="sai-settings-reset-prompt">↺ استعادة التعليمات الافتراضية</button>' +
              '</div>' +
            '</div>' +

            '<div class="sai-settings-card">' +
              '<h5>💾 الظهور وإدارة السجل</h5>' +
              '<div class="sai-switch-row">' +
                '<span class="sai-hint" style="color:inherit; font-weight:600;">إظهار زر «إسأل AI» في الشريط العلوي</span>' +
                '<input type="checkbox" id="sai-settings-toolbar-visible">' +
              '</div>' +
              '<div class="sai-field-row">' +
                '<button type="button" class="sai-mini-btn" id="sai-export-history-btn">📤 تصدير السجل (.json)</button>' +
                '<button type="button" class="sai-mini-btn" id="sai-import-history-btn">📥 استيراد سجل</button>' +
                '<input type="file" id="sai-import-history-file" accept=".json,application/json" style="display:none;">' +
              '</div>' +
            '</div>' +
          '</div>' +

          '<!-- Memory / History Drawer Backdrop & Panel -->' +
          '<div class="sai-history-backdrop" id="sai-history-backdrop"></div>' +
          '<aside class="sai-history-drawer" id="sai-history-drawer" aria-label="سجل محادثات إسأل AI">' +
            '<div class="sai-drawer-hdr">' +
              '<div>' +
                '<h4>🧠 سجل وذاكرة إسأل AI</h4>' +
                '<p class="sai-drawer-sub">سجل مستقل خاص بهذه الشاشة فقط</p>' +
              '</div>' +
              '<button type="button" class="sai-hdr-btn is-icon-only" id="sai-drawer-close-btn" title="إغلاق السجل">✕</button>' +
            '</div>' +
            '<div class="sai-drawer-tools">' +
              '<button type="button" class="sai-drawer-new-btn" id="sai-drawer-new-btn">＋ بدء محادثة جديدة</button>' +
              '<input type="search" class="sai-history-search" id="sai-history-search" placeholder="ابحث في السجل بالعنوان أو المحتوى..." autocomplete="off">' +
            '</div>' +
            '<div class="sai-history-list" id="sai-history-list"></div>' +
            '<div class="sai-drawer-footer" id="sai-drawer-footer">' +
              '<span id="sai-drawer-count-label">0 محادثات</span>' +
              '<div id="sai-drawer-clear-wrap">' +
                '<button type="button" class="sai-clear-all-btn" id="sai-clear-all-btn">🗑️ مسح الكل</button>' +
              '</div>' +
            '</div>' +
          '</aside>' +
        '</div>' +
      '</div>';

    document.body.appendChild(overlay);
    bindDOMEvents();
  }

  function bindDOMEvents() {
    var overlay = document.getElementById('standalone-ai-overlay');
    var shell = document.getElementById('sai-shell');
    if (overlay) {
      overlay.addEventListener('click', function (e) {
        if (e.target === overlay) close();
      });
    }
    if (shell) {
      shell.addEventListener('click', function (e) { e.stopPropagation(); });
    }

    document.getElementById('sai-btn-close').addEventListener('click', close);
    document.getElementById('sai-btn-new-chat').addEventListener('click', startNewChat);
    document.getElementById('sai-btn-history').addEventListener('click', toggleHistoryDrawer);
    document.getElementById('sai-btn-settings').addEventListener('click', function () {
      toggleSettingsView(!_settingsOpen);
    });
    document.getElementById('sai-model-badge').addEventListener('click', function () {
      toggleSettingsView(true);
    });

    document.getElementById('sai-drawer-close-btn').addEventListener('click', function () {
      setHistoryDrawerOpen(false);
    });
    document.getElementById('sai-history-backdrop').addEventListener('click', function () {
      setHistoryDrawerOpen(false);
    });
    document.getElementById('sai-drawer-new-btn').addEventListener('click', function () {
      startNewChat();
      setHistoryDrawerOpen(false);
    });

    var searchEl = document.getElementById('sai-history-search');
    searchEl.addEventListener('input', function () {
      _historySearch = this.value || '';
      renderHistoryList();
    });

    // Input & Sending
    var inputEl = document.getElementById('sai-input');
    inputEl.addEventListener('input', function () {
      this.style.height = 'auto';
      this.style.height = Math.min(132, this.scrollHeight) + 'px';
    });
    inputEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });
    document.getElementById('sai-send-btn').addEventListener('click', sendMessage);

    // Image attachments
    var attachBtn = document.getElementById('sai-attach-img-btn');
    var fileInp = document.getElementById('sai-img-file-input');
    attachBtn.addEventListener('click', function () {
      fileInp.value = '';
      fileInp.click();
    });
    fileInp.addEventListener('change', handleImagesPicked);

    // Settings view events
    document.getElementById('sai-settings-back-btn').addEventListener('click', function () {
      toggleSettingsView(false);
    });
    document.getElementById('sai-settings-toggle-key-vis').addEventListener('click', function () {
      var kInp = document.getElementById('sai-settings-new-key');
      if (kInp) kInp.type = kInp.type === 'password' ? 'text' : 'password';
    });
    document.getElementById('sai-settings-add-key').addEventListener('click', addKeyFromSettingsInput);
    document.getElementById('sai-settings-new-key').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        addKeyFromSettingsInput();
      }
    });
    document.getElementById('sai-settings-test-key').addEventListener('click', testStandaloneKey);
    document.getElementById('sai-settings-import-legacy-keys').addEventListener('click', importKeysCopyFromLegacy);

    document.getElementById('sai-settings-model').addEventListener('change', function () {
      saveModel(this.value);
    });
    document.getElementById('sai-settings-memory-enabled').addEventListener('change', function () {
      savePrefs({ memoryEnabled: !!this.checked });
    });
    document.getElementById('sai-settings-history-limit').addEventListener('change', function () {
      var val = this.value === 'all' ? 'all' : (parseInt(this.value, 10) || 24);
      savePrefs({ historyLimit: val });
    });
    document.getElementById('sai-settings-temp').addEventListener('change', function () {
      savePrefs({ temperature: parseFloat(this.value) || 0.65 });
    });
    document.getElementById('sai-settings-system-prompt').addEventListener('input', function () {
      savePrefs({ systemPrompt: this.value });
    });
    document.getElementById('sai-settings-reset-prompt').addEventListener('click', function () {
      savePrefs({ systemPrompt: DEFAULT_SYSTEM_PROMPT });
      syncInlineSettingsValues();
      showToast('تمت استعادة التعليمات الافتراضية ✓');
    });
    document.getElementById('sai-settings-toolbar-visible').addEventListener('change', function () {
      setEnabled(!!this.checked);
    });

    document.getElementById('sai-export-history-btn').addEventListener('click', exportHistoryJson);
    var impBtn = document.getElementById('sai-import-history-btn');
    var impFile = document.getElementById('sai-import-history-file');
    impBtn.addEventListener('click', function () {
      impFile.value = '';
      impFile.click();
    });
    impFile.addEventListener('change', importHistoryJsonFile);
  }

  // ── Image Attachment Compression ──
  function _compressImageFile(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var origDataUrl = String(reader.result || '');
        var img = new Image();
        img.onload = function () {
          var maxSide = 1280;
          var w = img.naturalWidth || img.width;
          var h = img.naturalHeight || img.height;
          if (w > maxSide || h > maxSide) {
            var ratio = Math.min(maxSide / w, maxSide / h);
            w = Math.max(1, Math.round(w * ratio));
            h = Math.max(1, Math.round(h * ratio));
          }
          var canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          var ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          var outUrl = canvas.toDataURL('image/jpeg', 0.82);
          var b64 = outUrl.replace(/^data:image\/[^;]+;base64,/, '');
          resolve({
            id: _makeId(),
            mimeType: 'image/jpeg',
            base64: b64,
            dataUrl: outUrl
          });
        };
        img.onerror = function () {
          var m = origDataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
          if (m) {
            resolve({ id: _makeId(), mimeType: m[1], base64: m[2], dataUrl: origDataUrl });
          } else {
            reject(new Error('تعذر قراءة الصورة'));
          }
        };
        img.src = origDataUrl;
      };
      reader.onerror = function () { reject(new Error('تعذر قراءة الملف')); };
      reader.readAsDataURL(file);
    });
  }

  function handleImagesPicked(e) {
    var files = e.target && e.target.files ? Array.prototype.slice.call(e.target.files, 0, 4) : [];
    if (!files.length) return;
    Promise.all(files.map(_compressImageFile)).then(function (items) {
      _stagedImages = _stagedImages.concat(items).slice(0, 4);
      renderStagedImages();
    }).catch(function (err) {
      showToast(err && err.message ? err.message : 'تعذر إرفاق الصورة', true);
    });
  }

  function renderStagedImages() {
    var strip = document.getElementById('sai-staged-strip');
    if (!strip) return;
    if (!_stagedImages.length) {
      strip.classList.remove('is-visible');
      strip.innerHTML = '';
      return;
    }
    strip.classList.add('is-visible');
    strip.innerHTML = '';
    _stagedImages.forEach(function (img, idx) {
      var chip = document.createElement('div');
      chip.className = 'sai-staged-chip';
      var imageEl = document.createElement('img');
      imageEl.src = img.dataUrl;
      imageEl.alt = 'صورة مرفقة';
      var remBtn = document.createElement('button');
      remBtn.type = 'button';
      remBtn.className = 'sai-staged-remove';
      remBtn.textContent = '✕';
      remBtn.title = 'إزالة';
      remBtn.addEventListener('click', function () {
        _stagedImages.splice(idx, 1);
        renderStagedImages();
      });
      chip.appendChild(imageEl);
      chip.appendChild(remBtn);
      strip.appendChild(chip);
    });
  }

  // ── Render UI Functions ──
  function updateHeaderUI() {
    var titleEl = document.getElementById('sai-header-title');
    var modelBadge = document.getElementById('sai-model-badge');
    var countBadge = document.getElementById('sai-history-count');
    var activeSess = getActiveSession();
    if (titleEl) {
      titleEl.textContent = activeSess ? ('إسأل AI • ' + (activeSess.title || 'محادثة')) : 'إسأل AI';
    }
    if (modelBadge) {
      var m = loadModel();
      modelBadge.textContent = MODEL_LABELS[m] || m;
    }
    if (countBadge) {
      countBadge.textContent = String(_sessions.length);
    }
  }

  function setLoading(v) {
    _isLoading = !!v;
    var sendBtn = document.getElementById('sai-send-btn');
    var inp = document.getElementById('sai-input');
    if (sendBtn) sendBtn.disabled = _isLoading;
    if (inp) inp.disabled = _isLoading;
    if (_slowNetTimer) {
      clearTimeout(_slowNetTimer);
      _slowNetTimer = null;
    }
    var existing = document.getElementById('sai-typing-indicator');
    if (_isLoading) {
      if (!existing) {
        var body = document.getElementById('sai-chat-body');
        if (body) {
          var row = document.createElement('div');
          row.id = 'sai-typing-indicator';
          row.className = 'sai-bubble-row sai-bubble-row-bot';
          row.innerHTML =
            '<div class="sai-bubble sai-bubble-bot sai-typing-bubble">' +
              '<span class="sai-typing-dots"><span></span><span></span><span></span></span>' +
              '<span class="sai-typing-label" id="sai-typing-label">جاري صياغة الرد...</span>' +
              '<span class="sai-typing-ctrls">' +
                '<button type="button" class="sai-ctrl-btn is-stop" id="sai-btn-stop-req" title="إيقاف الطلب" aria-label="إيقاف">' +
                  '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>' +
                '</button>' +
                '<button type="button" class="sai-ctrl-btn is-retry" id="sai-btn-retry-top" title="إعادة المحاولة" aria-label="إعادة المحاولة">' +
                  '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline></svg>' +
                '</button>' +
              '</span>' +
            '</div>';
          body.appendChild(row);
          row.querySelector('#sai-btn-stop-req').addEventListener('click', stopActiveRequest);
          row.querySelector('#sai-btn-retry-top').addEventListener('click', retryLastRequest);
          row.scrollIntoView({ behavior: 'smooth', block: 'end' });
        }
      }
      _slowNetTimer = setTimeout(function () {
        var lbl = document.getElementById('sai-typing-label');
        if (lbl) lbl.textContent = 'الشبكة بطيئة — يمكنك الإيقاف أو إعادة المحاولة';
      }, 16000);
    } else if (existing) {
      existing.remove();
    }
  }

  function renderChatMessages() {
    var body = document.getElementById('sai-chat-body');
    if (!body) return;
    body.innerHTML = '';

    var msgs = getCurrentMessages();
    if (!msgs || msgs.length === 0) {
      var hasKeys = loadKeys().length > 0;
      var emptyDiv = document.createElement('div');
      emptyDiv.className = 'sai-empty';
      var setupHtml = hasKeys
        ? ''
        : '<div class="sai-setup-banner">' +
            '<span class="sai-setup-banner-text">⚠️ أضف مفتاح Gemini API الخاص بهذه الشاشة للبدء</span>' +
            '<button type="button" class="sai-setup-banner-btn" id="sai-open-setup-btn">⚙️ فتح إعدادات إسأل AI</button>' +
          '</div>';

      emptyDiv.innerHTML =
        '<span class="sai-empty-badge">✨ مستقل كلياً عن المحرر والسياقات الأخرى</span>' +
        '<div class="sai-empty-icon">🤖</div>' +
        '<h4>مساعدك المستقل — إسأل AI</h4>' +
        '<p>محادثات هذا القسم لها ذاكرتها وسجلّها وإعداداتها الخاصة التي لا تتداخل مع باقي أدوات الذكاء الاصطناعي في التطبيق.</p>' +
        setupHtml +
        '<div class="sai-starter-grid">' +
          '<button type="button" class="sai-starter-chip" data-prompt="اشرح لي فكرة معقدة بأسلوب مبسط مع مثال عملي">💡 شرح مبسط لفكرة</button>' +
          '<button type="button" class="sai-starter-chip" data-prompt="ساعدني في صياغة نص احترافي واضح ومنظم">✍️ صياغة نص</button>' +
          '<button type="button" class="sai-starter-chip" data-prompt="قارن بين خيارين مع المميزات والعيوب في جدول">📊 مقارنة في جدول</button>' +
        '</div>';

      body.appendChild(emptyDiv);
      var setupBtn = emptyDiv.querySelector('#sai-open-setup-btn');
      if (setupBtn) {
        setupBtn.addEventListener('click', function () { toggleSettingsView(true); });
      }
      emptyDiv.querySelectorAll('.sai-starter-chip').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var inp = document.getElementById('sai-input');
          if (inp) {
            inp.value = btn.getAttribute('data-prompt') || '';
            inp.focus();
          }
        });
      });
      return;
    }

    msgs.forEach(function (m, idx) {
      var row = document.createElement('div');
      row.className = 'sai-bubble-row ' + (m.role === 'user' ? 'sai-bubble-row-user' : 'sai-bubble-row-bot');
      var bubble = document.createElement('div');
      bubble.className = 'sai-bubble ' + (m.role === 'user' ? 'sai-bubble-user' : 'sai-bubble-bot') + (m.isError ? ' sai-bubble-error' : '');

      if (m.role === 'user' && Array.isArray(m.images) && m.images.length) {
        var imgWrap = document.createElement('div');
        imgWrap.className = 'sai-bubble-images';
        m.images.forEach(function (dataUrl) {
          var im = document.createElement('img');
          im.className = 'sai-bubble-thumb';
          im.src = dataUrl;
          im.alt = 'صورة مرفقة';
          imgWrap.appendChild(im);
        });
        bubble.appendChild(imgWrap);
      }

      var textDiv = document.createElement('div');
      textDiv.className = 'sai-bubble-text';
      if (m.role === 'model' && !m.isError && typeof window.marked !== 'undefined') {
        try {
          textDiv.innerHTML = _sanitizeHtml(window.marked.parse(String(m.content || '')));
        } catch (_) {
          textDiv.innerHTML = _escapeHtml(m.content || '').replace(/\n/g, '<br>');
        }
      } else {
        textDiv.innerHTML = _escapeHtml(m.content || '').replace(/\n/g, '<br>');
      }
      bubble.appendChild(textDiv);

      var timeEl = document.createElement('span');
      timeEl.className = 'sai-bubble-time';
      timeEl.textContent = m.time || '';
      bubble.appendChild(timeEl);

      if (m.role === 'model' && !m.isError) {
        var acts = document.createElement('div');
        acts.className = 'sai-bubble-actions';

        var copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'sai-msg-btn';
        copyBtn.textContent = '📋 نسخ';
        copyBtn.addEventListener('click', function () { copyResponse(idx); });

        var insertBtn = document.createElement('button');
        insertBtn.type = 'button';
        insertBtn.className = 'sai-msg-btn';
        insertBtn.textContent = '📄 إدراج في المحرر';
        insertBtn.addEventListener('click', function () { insertResponseToEditor(idx); });

        acts.appendChild(copyBtn);
        acts.appendChild(insertBtn);
        bubble.appendChild(acts);
      } else if (m.role === 'model' && m.isError && idx === msgs.length - 1) {
        var errActs = document.createElement('div');
        errActs.className = 'sai-bubble-actions';
        var retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'sai-msg-btn is-retry';
        retryBtn.textContent = '🔄 إعادة المحاولة';
        retryBtn.addEventListener('click', retryLastRequest);
        errActs.appendChild(retryBtn);
        bubble.appendChild(errActs);
      }

      row.appendChild(bubble);
      body.appendChild(row);
    });
  }

  // ── History / Memory Panel Rendering & Operations ──
  function renderHistoryFooter() {
    var countLbl = document.getElementById('sai-drawer-count-label');
    var clearWrap = document.getElementById('sai-drawer-clear-wrap');
    if (countLbl) countLbl.textContent = _sessions.length + ' محادثات';
    if (!clearWrap) return;

    if (!_sessions.length) {
      clearWrap.innerHTML = '';
      _confirmClearAll = false;
      return;
    }

    if (_confirmClearAll) {
      clearWrap.innerHTML =
        '<div style="display:flex; gap:5px; align-items:center;">' +
          '<button type="button" class="sai-clear-all-btn" id="sai-confirm-clear-yes">تأكيد المسح</button>' +
          '<button type="button" class="sai-mini-btn" id="sai-confirm-clear-no">إلغاء</button>' +
        '</div>';
      clearWrap.querySelector('#sai-confirm-clear-yes').addEventListener('click', function () {
        _sessions = [];
        _draftMessages = [];
        _confirmClearAll = false;
        persistActiveId('');
        persistSessions();
        renderHistoryList();
        renderChatMessages();
        showToast('تم مسح سجل «إسأل AI» بالكامل');
      });
      clearWrap.querySelector('#sai-confirm-clear-no').addEventListener('click', function () {
        _confirmClearAll = false;
        renderHistoryFooter();
      });
    } else {
      clearWrap.innerHTML = '<button type="button" class="sai-clear-all-btn" id="sai-clear-all-btn">🗑️ مسح الكل</button>';
      clearWrap.querySelector('#sai-clear-all-btn').addEventListener('click', function () {
        _confirmClearAll = true;
        renderHistoryFooter();
      });
    }
  }

  function renderHistoryList() {
    var listEl = document.getElementById('sai-history-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    var q = _historySearch.trim().toLowerCase();
    var sorted = _sessions.slice().sort(function (a, b) {
      if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
      return String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''));
    });

    var filtered = q
      ? sorted.filter(function (s) {
          if ((s.title || '').toLowerCase().indexOf(q) !== -1) return true;
          return Array.isArray(s.messages) && s.messages.some(function (m) {
            return m && m.content && String(m.content).toLowerCase().indexOf(q) !== -1;
          });
        })
      : sorted;

    if (!filtered.length) {
      var empty = document.createElement('div');
      empty.className = 'sai-history-empty';
      empty.textContent = q
        ? 'لا توجد نتائج مطابقة للبحث في السجل.'
        : 'لا توجد محادثات محفوظة في سجل «إسأل AI» بعد.\nابدأ أي سؤال وسيُحفظ هنا تلقائياً.';
      listEl.appendChild(empty);
      renderHistoryFooter();
      return;
    }

    filtered.forEach(function (sess) {
      var card = document.createElement('div');
      card.className = 'sai-session-card' + (sess.id === _activeSessionId ? ' is-active' : '');
      card.setAttribute('data-session-id', sess.id);

      if (_renamingSessionId === sess.id) {
        var rRow = document.createElement('div');
        rRow.className = 'sai-rename-row';
        var rInp = document.createElement('input');
        rInp.type = 'text';
        rInp.className = 'sai-rename-input';
        rInp.value = sess.title || '';
        var rSave = document.createElement('button');
        rSave.type = 'button';
        rSave.className = 'sai-sess-act-btn';
        rSave.textContent = '✓';
        rSave.title = 'حفظ الاسم';
        var rCancel = document.createElement('button');
        rCancel.type = 'button';
        rCancel.className = 'sai-sess-act-btn';
        rCancel.textContent = '✕';
        rCancel.title = 'إلغاء';

        var commitRename = function (ev) {
          if (ev) ev.stopPropagation();
          var nextTitle = rInp.value.trim();
          if (nextTitle) {
            sess.title = nextTitle;
            persistSessions();
          }
          _renamingSessionId = null;
          renderHistoryList();
        };
        rInp.addEventListener('click', function (ev) { ev.stopPropagation(); });
        rInp.addEventListener('keydown', function (ev) {
          ev.stopPropagation();
          if (ev.key === 'Enter') commitRename(ev);
          if (ev.key === 'Escape') { _renamingSessionId = null; renderHistoryList(); }
        });
        rSave.addEventListener('click', commitRename);
        rCancel.addEventListener('click', function (ev) {
          ev.stopPropagation();
          _renamingSessionId = null;
          renderHistoryList();
        });
        rRow.appendChild(rInp);
        rRow.appendChild(rSave);
        rRow.appendChild(rCancel);
        card.appendChild(rRow);
        setTimeout(function () { rInp.focus(); rInp.select(); }, 20);
      } else {
        var topRow = document.createElement('div');
        topRow.className = 'sai-session-top';

        var titleSpan = document.createElement('div');
        titleSpan.className = 'sai-session-title';
        titleSpan.textContent = (sess.pinned ? '📌 ' : '') + (sess.title || 'محادثة');

        var actGroup = document.createElement('div');
        actGroup.className = 'sai-session-actions';

        var pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = 'sai-sess-act-btn' + (sess.pinned ? ' is-pinned' : '');
        pinBtn.textContent = '📌';
        pinBtn.title = sess.pinned ? 'إلغاء التثبيت' : 'تثبيت المحادثة';
        pinBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          sess.pinned = !sess.pinned;
          persistSessions();
          renderHistoryList();
        });

        var renBtn = document.createElement('button');
        renBtn.type = 'button';
        renBtn.className = 'sai-sess-act-btn';
        renBtn.textContent = '✏️';
        renBtn.title = 'إعادة تسمية';
        renBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          _renamingSessionId = sess.id;
          renderHistoryList();
        });

        var delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'sai-sess-act-btn is-del';
        delBtn.textContent = '🗑️';
        delBtn.title = 'حذف المحادثة';
        delBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          deleteSession(sess.id);
        });

        actGroup.appendChild(pinBtn);
        actGroup.appendChild(renBtn);
        actGroup.appendChild(delBtn);
        topRow.appendChild(titleSpan);
        topRow.appendChild(actGroup);
        card.appendChild(topRow);
      }

      var validMsgs = (sess.messages || []).filter(function (m) { return m && !m.isError; });
      var lastMsg = validMsgs.length ? validMsgs[validMsgs.length - 1] : null;
      var snippet = document.createElement('div');
      snippet.className = 'sai-session-snippet';
      snippet.textContent = lastMsg ? String(lastMsg.content || '').replace(/\s+/g, ' ').trim() : 'لا توجد رسائل';

      var meta = document.createElement('div');
      meta.className = 'sai-session-meta';
      var countSpan = document.createElement('span');
      countSpan.textContent = validMsgs.length + ' رسائل';
      var dateSpan = document.createElement('span');
      dateSpan.textContent = _formatSessionDate(sess.updatedAt || sess.createdAt);
      meta.appendChild(countSpan);
      meta.appendChild(dateSpan);

      card.appendChild(snippet);
      card.appendChild(meta);

      card.addEventListener('click', function () {
        selectSession(sess.id);
      });

      listEl.appendChild(card);
    });

    renderHistoryFooter();
  }

  function selectSession(sessionId) {
    if (_renamingSessionId && _renamingSessionId !== sessionId) _renamingSessionId = null;
    persistActiveId(sessionId);
    _draftMessages = [];
    setHistoryDrawerOpen(false);
    if (_settingsOpen) toggleSettingsView(false);
    updateHeaderUI();
    renderChatMessages();
    renderHistoryList();
    setTimeout(function () {
      var body = document.getElementById('sai-chat-body');
      if (body) body.scrollTop = body.scrollHeight;
    }, 60);
  }

  function deleteSession(sessionId) {
    _sessions = _sessions.filter(function (s) { return s && s.id !== sessionId; });
    if (_activeSessionId === sessionId) {
      persistActiveId('');
      _draftMessages = [];
    }
    persistSessions();
    renderHistoryList();
    renderChatMessages();
  }

  function startNewChat() {
    abortActiveRequestSilently();
    _renamingSessionId = null;
    _draftMessages = [];
    _stagedImages = [];
    persistActiveId('');
    renderStagedImages();
    if (_settingsOpen) toggleSettingsView(false);
    updateHeaderUI();
    renderChatMessages();
    renderHistoryList();
    setTimeout(function () {
      var inp = document.getElementById('sai-input');
      if (inp) inp.focus();
    }, 80);
  }

  function setHistoryDrawerOpen(open) {
    _historyOpen = !!open;
    _confirmClearAll = false;
    var drawer = document.getElementById('sai-history-drawer');
    var backdrop = document.getElementById('sai-history-backdrop');
    var btn = document.getElementById('sai-btn-history');
    if (drawer) drawer.classList.toggle('is-open', _historyOpen);
    if (backdrop) backdrop.classList.toggle('is-open', _historyOpen);
    if (btn) btn.classList.toggle('is-active', _historyOpen);
    if (_historyOpen) renderHistoryList();
  }

  function toggleHistoryDrawer() {
    setHistoryDrawerOpen(!_historyOpen);
  }

  // ── Settings Sub-View Logic ──
  function isSettingsOpen() {
    return _settingsOpen;
  }

  function toggleSettingsView(open) {
    _settingsOpen = !!open;
    var sView = document.getElementById('sai-settings-view');
    var cView = document.getElementById('sai-chat-view');
    var btn = document.getElementById('sai-btn-settings');
    if (sView) sView.classList.toggle('is-open', _settingsOpen);
    if (cView) cView.style.display = _settingsOpen ? 'none' : 'flex';
    if (btn) btn.classList.toggle('is-active', _settingsOpen);
    if (_settingsOpen) {
      setHistoryDrawerOpen(false);
      syncInlineSettingsValues();
      renderSettingsKeysList();
    } else {
      updateHeaderUI();
      renderChatMessages();
    }
  }

  function syncInlineSettingsValues() {
    var modelSel = document.getElementById('sai-settings-model');
    var memChk = document.getElementById('sai-settings-memory-enabled');
    var limitSel = document.getElementById('sai-settings-history-limit');
    var tempSel = document.getElementById('sai-settings-temp');
    var sysTa = document.getElementById('sai-settings-system-prompt');
    var visChk = document.getElementById('sai-settings-toolbar-visible');
    var prefs = loadPrefs();
    if (modelSel) modelSel.value = loadModel();
    if (memChk) memChk.checked = prefs.memoryEnabled !== false;
    if (limitSel) limitSel.value = String(prefs.historyLimit || 24);
    if (tempSel) tempSel.value = String(prefs.temperature || 0.65);
    if (sysTa) sysTa.value = prefs.systemPrompt || DEFAULT_SYSTEM_PROMPT;
    if (visChk) visChk.checked = isEnabled();

    var legacyImportWrap = document.getElementById('sai-import-legacy-wrap');
    if (legacyImportWrap) {
      var hasLegacy = false;
      try {
        var rawLeg = localStorage.getItem('vienix_ai_keys');
        hasLegacy = !!(rawLeg && JSON.parse(rawLeg).length > 0);
      } catch (_) {}
      legacyImportWrap.style.display = (hasLegacy && loadKeys().length === 0) ? 'block' : 'none';
    }
  }

  function renderSettingsKeysList() {
    var listEl = document.getElementById('sai-settings-keys-list');
    if (!listEl) return;
    var keys = loadKeys();
    listEl.innerHTML = '';
    if (!keys.length) {
      var p = document.createElement('p');
      p.className = 'sai-hint';
      p.textContent = 'لم تتم إضافة أي مفتاح خاص بـ «إسأل AI» بعد.';
      listEl.appendChild(p);
      syncInlineSettingsValues();
      return;
    }
    keys.forEach(function (k, idx) {
      var row = document.createElement('div');
      row.className = 'sai-key-item';
      var codeEl = document.createElement('code');
      var masked = k.length > 12 ? (k.slice(0, 8) + '••••••' + k.slice(-4)) : '••••••';
      codeEl.textContent = (idx + 1) + '. ' + masked;
      codeEl.dir = 'ltr';
      var delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'sai-mini-btn';
      delBtn.textContent = 'حذف';
      delBtn.addEventListener('click', function () {
        var next = loadKeys();
        next.splice(idx, 1);
        saveKeys(next);
        showToast('تم حذف المفتاح');
      });
      row.appendChild(codeEl);
      row.appendChild(delBtn);
      listEl.appendChild(row);
    });
    syncInlineSettingsValues();
  }

  function addKeyFromSettingsInput() {
    var inp = document.getElementById('sai-settings-new-key');
    if (!inp) return;
    var val = inp.value.trim();
    if (!val) return;
    var keys = loadKeys();
    keys.push(val);
    saveKeys(keys);
    inp.value = '';
    inp.type = 'password';
    showToast('تمت إضافة المفتاح الخاص بـ «إسأل AI» ✓');
  }

  function importKeysCopyFromLegacy() {
    try {
      var raw = localStorage.getItem('vienix_ai_keys');
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || !parsed.length) return;
      var decoded = parsed.map(function (k) { return _b64d(k); }).filter(Boolean);
      if (!decoded.length) return;
      saveKeys(loadKeys().concat(decoded));
      showToast('تم نسخ المفاتيح بنجاح — وأصبحت مستقلة الآن ✓');
    } catch (_) {
      showToast('تعذر نسخ المفاتيح', true);
    }
  }

  function testStandaloneKey() {
    var inp = document.getElementById('sai-settings-new-key');
    var key = (inp && inp.value.trim()) || '';
    if (!key) {
      var keys = loadKeys();
      key = keys.length ? keys[0] : '';
    }
    if (!key) {
      showToast('أدخل مفتاحاً لاختباره أولاً', true);
      return;
    }
    var model = loadModel() || DEFAULT_MODEL;
    var url = GEMINI_API_BASE + '/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key);
    showToast('جاري اختبار المفتاح...');
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'مرحبا' }] }], generationConfig: { maxOutputTokens: 10 } })
    }).then(function (res) {
      if (res.ok || res.status === 200 || res.status === 400) {
        showToast('✅ المفتاح الخاص يعمل بنجاح!');
      } else if (res.status === 403 || res.status === 401) {
        showToast('❌ المفتاح غير صالح أو مرفوض (' + res.status + ')', true);
      } else if (res.status === 429) {
        showToast('⚠️ المفتاح استنفد الحصة مؤقتاً (429)', true);
      } else {
        showToast('خطأ ' + res.status, true);
      }
    }).catch(function (err) {
      showToast('تعذر الاتصال: ' + (err && err.message ? err.message : ''), true);
    });
  }

  function exportHistoryJson() {
    var data = {
      app: 'Vienix Standalone AI History',
      exportedAt: new Date().toISOString(),
      model: loadModel(),
      sessions: _sessions
    };
    var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'vienix-ask-ai-history-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    showToast('تم تصدير سجل «إسأل AI» بنجاح ✓');
  }

  function importHistoryJsonFile(e) {
    var file = e.target && e.target.files && e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var parsed = JSON.parse(String(reader.result || '{}'));
        var imported = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.sessions) ? parsed.sessions : null);
        if (!imported) throw new Error('صيغة غير صالحة');
        var byId = {};
        _sessions.forEach(function (s) { if (s && s.id) byId[s.id] = s; });
        imported.forEach(function (s) {
          if (s && Array.isArray(s.messages)) {
            var sid = s.id || _makeId();
            byId[sid] = Object.assign({}, s, { id: sid });
          }
        });
        _sessions = Object.keys(byId).map(function (k) { return byId[k]; });
        persistSessions();
        renderHistoryList();
        showToast('تم استيراد السجل بنجاح ✓');
      } catch (err) {
        showToast('ملف السجل غير صالح', true);
      }
    };
    reader.readAsText(file);
  }

  // ── Chat Messaging Flow ──
  function _executeAttempt(attempt) {
    if (!attempt) return;
    var mySeq = ++_reqSeq;
    _lastRequestSnapshot = attempt;

    if (_abortCtrl) {
      try { _abortCtrl.abort(); } catch (_) {}
    }
    _abortCtrl = new AbortController();
    setLoading(true);

    _callGeminiStandalone(attempt.contents, { signal: _abortCtrl.signal }).then(function (res) {
      if (mySeq !== _reqSeq) return;
      var sess = _sessions.find(function (s) { return s && s.id === attempt.sessionId; });
      if (!sess) return;

      // Remove any trailing transient error bubbles before appending valid response
      while (sess.messages.length && sess.messages[sess.messages.length - 1].isError) {
        sess.messages.pop();
      }
      sess.messages.push({
        role: 'model',
        content: res.text,
        time: _formatTimeShort(),
        ts: Date.now()
      });
      sess.modelUsed = res.modelUsed || loadModel();
      sess.updatedAt = new Date().toISOString();

      persistSessions();
      setLoading(false);
      renderChatMessages();
      if (_historyOpen) renderHistoryList();

      setTimeout(function () {
        var bubbles = document.querySelectorAll('#sai-chat-body .sai-bubble-bot');
        if (bubbles.length) bubbles[bubbles.length - 1].scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 90);
    }).catch(function (err) {
      if (mySeq !== _reqSeq) return;
      var sess = _sessions.find(function (s) { return s && s.id === attempt.sessionId; });
      var targetArr = sess ? sess.messages : _draftMessages;
      targetArr.push({
        role: 'model',
        content: '⚠️ ' + (err && err.message ? err.message : 'تعذر الاتصال'),
        time: _formatTimeShort(),
        ts: Date.now(),
        isError: true
      });
      setLoading(false);
      renderChatMessages();
    });
  }

  function sendMessage() {
    var inp = document.getElementById('sai-input');
    var text = inp ? inp.value.trim() : '';
    var imagesToSend = _stagedImages.slice();
    if (!text && !imagesToSend.length) return;
    if (_isLoading) return;

    if (inp) {
      inp.value = '';
      inp.style.height = 'auto';
    }
    _stagedImages = [];
    renderStagedImages();

    // Create or reuse active session cleanly
    var sess = getActiveSession();
    var nowIso = new Date().toISOString();
    if (!sess) {
      var newId = _makeId();
      sess = {
        id: newId,
        title: _autoTitleFromMessage(text, imagesToSend.length > 0),
        createdAt: nowIso,
        updatedAt: nowIso,
        pinned: false,
        modelUsed: loadModel(),
        messages: []
      };
      _sessions.unshift(sess);
      persistActiveId(newId);
    } else if (sess.title === 'محادثة مع صورة مرفقة' && text) {
      sess.title = _autoTitleFromMessage(text, false);
    }

    // Remove previous transient error bubble if user asks follow-up directly
    while (sess.messages.length && sess.messages[sess.messages.length - 1].isError) {
      sess.messages.pop();
    }

    var userMsg = {
      role: 'user',
      content: text,
      time: _formatTimeShort(),
      ts: Date.now()
    };
    if (imagesToSend.length) {
      userMsg.images = imagesToSend.map(function (im) { return im.dataUrl; });
    }
    sess.messages.push(userMsg);
    sess.updatedAt = nowIso;
    persistSessions();

    renderChatMessages();
    if (_historyOpen) renderHistoryList();

    var contents = _buildConversationContents(sess.messages, imagesToSend);
    _executeAttempt({
      sessionId: sess.id,
      contents: contents
    });
  }

  function abortActiveRequestSilently() {
    _reqSeq++;
    if (_abortCtrl) {
      try { _abortCtrl.abort(); } catch (_) {}
      _abortCtrl = null;
    }
    setLoading(false);
  }

  function stopActiveRequest() {
    abortActiveRequestSilently();
    var msgs = getCurrentMessages();
    msgs.push({
      role: 'model',
      content: '⏹️ تم إيقاف الطلب.',
      time: _formatTimeShort(),
      ts: Date.now(),
      isError: true
    });
    renderChatMessages();
  }

  function retryLastRequest() {
    var msgs = getCurrentMessages();
    if (msgs.length && msgs[msgs.length - 1].isError) {
      msgs.pop();
      renderChatMessages();
    }
    if (_lastRequestSnapshot) {
      _executeAttempt(_lastRequestSnapshot);
    }
  }

  function copyResponse(idx) {
    var msgs = getCurrentMessages();
    if (idx < 0 || idx >= msgs.length) return;
    var text = String(msgs[idx].content || '');
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(function () {
        showToast('تم نسخ الرد ✓');
      }).catch(function () {
        showToast('تعذر النسخ', true);
      });
    }
  }

  function insertResponseToEditor(idx) {
    var msgs = getCurrentMessages();
    if (idx < 0 || idx >= msgs.length) return;
    var content = String(msgs[idx].content || '');
    if (!content) return;
    var isClassic = typeof window.isClassicMode !== 'undefined' && window.isClassicMode;
    var editor = document.getElementById(isClassic ? 'classic-markdown-input' : 'markdown-input');
    if (!editor) return;
    var start = editor.selectionStart || editor.value.length;
    var end = editor.selectionEnd || editor.value.length;
    var before = editor.value.substring(0, start);
    var after = editor.value.substring(end);
    var insertText = (before.length > 0 && before.slice(-1) !== '\n') ? '\n' + content : content;
    editor.value = before + insertText + after;
    editor.selectionStart = editor.selectionEnd = start + insertText.length;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    showToast('تم إدراج الرد في المحرر بنجاح ✓');
  }

  // ── Modal Lifecycle & App Toolbar Sync ──
  function open() {
    init();
    ensureDOM();
    // Refresh sessions cleanly in case Drive pull / restore updated VienixIDB
    _sessions = loadSessionsFromStore();
    var savedActive = _getStored(STORAGE_KEYS.ACTIVE_ID) || '';
    _activeSessionId = savedActive;
    if (_activeSessionId && !getActiveSession()) {
      _activeSessionId = '';
    }

    var overlay = document.getElementById('standalone-ai-overlay');
    if (!overlay) return;
    setHistoryDrawerOpen(false);
    toggleSettingsView(false);
    updateHeaderUI();
    renderChatMessages();
    overlay.classList.add('is-open');

    setTimeout(function () {
      var inp = document.getElementById('sai-input');
      if (inp) inp.focus();
      var body = document.getElementById('sai-chat-body');
      if (body && getCurrentMessages().length) {
        body.scrollTop = body.scrollHeight;
      }
    }, 120);
  }

  function close() {
    abortActiveRequestSilently();
    setHistoryDrawerOpen(false);
    _renamingSessionId = null;
    _confirmClearAll = false;
    var overlay = document.getElementById('standalone-ai-overlay');
    if (overlay) overlay.classList.remove('is-open');
  }

  function isOpen() {
    var overlay = document.getElementById('standalone-ai-overlay');
    return !!(overlay && overlay.classList.contains('is-open'));
  }

  function syncToolbarButton() {
    var btn = document.getElementById('btn-ask-ai');
    if (btn) btn.style.display = isEnabled() ? 'inline-flex' : 'none';
  }

  function syncSettingsUI() {
    var modalChk = document.getElementById('s-standalone-ai-enabled');
    if (modalChk) modalChk.checked = isEnabled();
    syncInlineSettingsValues();
  }

  function refreshFromStore() {
    _sessions = loadSessionsFromStore();
    _activeSessionId = _getStored(STORAGE_KEYS.ACTIVE_ID) || '';
    syncToolbarButton();
    syncSettingsUI();
    if (isOpen()) {
      updateHeaderUI();
      renderChatMessages();
      if (_historyOpen) renderHistoryList();
    }
  }

  function init() {
    if (_initialized) return;
    _initialized = true;
    bootstrapOnce();
    ensureDOM();
    refreshFromStore();
    if (window.VienixIDB && typeof window.VienixIDB.openDB === 'function') {
      try {
        window.VienixIDB.openDB().then(function () {
          refreshFromStore();
        });
      } catch (_) {}
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Re-sync after Settings modal opens or Drive/Backup restores state
  window.addEventListener('storage', function () {
    _sessions = loadSessionsFromStore();
    syncToolbarButton();
    syncSettingsUI();
    if (isOpen()) {
      updateHeaderUI();
      renderChatMessages();
      if (_historyOpen) renderHistoryList();
    }
  });

  window.VienixStandaloneAI = {
    STORAGE_KEYS: STORAGE_KEYS,
    open: open,
    close: close,
    isOpen: isOpen,
    isEnabled: isEnabled,
    setEnabled: setEnabled,
    syncToolbarButton: syncToolbarButton,
    syncSettingsUI: syncSettingsUI,
    startNewChat: startNewChat,
    openHistory: function () { setHistoryDrawerOpen(true); },
    closeHistory: function () { setHistoryDrawerOpen(false); },
    openSettings: function () { toggleSettingsView(true); },
    closeSettings: function () { toggleSettingsView(false); },
    getSessions: function () { return JSON.parse(JSON.stringify(_sessions)); },
    getActiveSessionId: function () { return _activeSessionId; },
    loadKeys: loadKeys,
    saveKeys: saveKeys,
    loadModel: loadModel,
    saveModel: saveModel,
    loadPrefs: loadPrefs,
    savePrefs: savePrefs,
    sendMessage: sendMessage
  };

  window.openStandaloneAiModal = open;
  window.closeStandaloneAiModal = close;
  window.toggleStandaloneAiFeature = function (enabled) {
    setEnabled(!!enabled);
  };
})();
