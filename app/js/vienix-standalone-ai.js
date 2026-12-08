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
    DISCOVERED_MODELS: 'vienix_standalone_ai_discovered_models_v2',
    BOOTSTRAPPED: 'vienix_standalone_ai_bootstrapped_v1',
    AUDIO_BOOT: 'vienix_standalone_ai_audio_boot_v1'
  };

  var GEMINI_UPLOAD_URL = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
  var GEMINI_INLINE_MAX_BYTES = 14 * 1024 * 1024;
  var GROQ_WHISPER_MAX_BYTES = 25 * 1024 * 1024;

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
    '4. تذكّر سياق الرسائل السابقة في هذه المحادثة وابنِ عليها باتساق.\n' +
    '5. ' + ((window.VienixAiModels && window.VienixAiModels.COLOR_SYSTEM_RULE) ||
      'عند طلب تلوين النص أو النحو: طبّق التلوين فقط على الكلمات والعبارات والجمل المستهدفة وما يقابلها مباشرة من ترجمتها إن وُجدت، واترك نصوص الشرح والتمهيد والتسميات بلا تلوين؛ وإذا لم توجد ترجمة للنص الأجنبي فلوّن النص الأجنبي وحده فقط.');

  var DEFAULT_PREFS = {
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    temperature: 0.65,
    maxTokens: 4096,
    memoryEnabled: true,
    historyLimit: 24,
    audioEngine: 'auto',
    groqKeyEnc: ''
  };

  var AUDIO_PRESET_LABELS = {
    structured: '✨ ملاحظة منظّمة',
    verbatim: '📝 تفريغ حرفي',
    mermaid: '🧠 ملخص + Mermaid',
    timestamps: '⏱️ فهرس [mm:ss]',
    lang_card: '🌍 بطاقة لغة',
    free: '💬 سؤال حر'
  };

  // Internal runtime state (zero globals shared with #ai-chat-overlay)
  var _sessions = [];
  var _activeSessionId = '';
  var _draftMessages = [];
  var _stagedImages = []; // [{ id, mimeType, base64, dataUrl }]
  var _stagedAudio = null; // { tempId, blob, mimeType, groqMime, fileName, sizeBytes, durationSec, objectUrl }
  var _selectedAudioPreset = 'structured';
  var _sessionAudioBlobs = Object.create(null); // in-memory session audio URLs & blobs (never stored as base64 in LS)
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
    if (window.VienixSecurity && typeof window.VienixSecurity.sanitizeChatHtml === 'function') {
      return window.VienixSecurity.sanitizeChatHtml(rawHtml);
    }
    var tpl = document.createElement('template');
    tpl.innerHTML = rawHtml || '';
    var blocked = tpl.content.querySelectorAll('script, iframe, frame, frameset, object, embed, applet, base, meta, form, style, link, noscript, svg foreignObject');
    for (var i = 0; i < blocked.length; i++) {
      blocked[i].remove();
    }
    var all = tpl.content.querySelectorAll('*');
    for (var j = 0; j < all.length; j++) {
      var el = all[j];
      var attrs = el.attributes;
      for (var k = attrs.length - 1; k >= 0; k--) {
        var name = attrs[k].name.toLowerCase();
        var val = String(attrs[k].value || '').replace(/[\u0000-\u0020\u007f]+/g, '').trim().toLowerCase();
        if (name.indexOf('on') === 0 || name === 'srcdoc' || name === 'formaction') {
          el.removeAttribute(attrs[k].name);
        } else if ((name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action') && /^(?:javascript:|vbscript:|data:text\/html|data:application\/)/i.test(val)) {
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
    if (window.isSettingsSessionActive && window.isSettingsSessionActive() && window.getStagedSettingsStorage) {
      return window.getStagedSettingsStorage(STORAGE_KEYS.ENABLED) === 'true';
    }
    return _getStored(STORAGE_KEYS.ENABLED) === 'true';
  }

  function setEnabled(v) {
    var val = v ? 'true' : 'false';
    if (window.isSettingsSessionActive && window.isSettingsSessionActive() && window.stageSettingsStorageWrite) {
      window.stageSettingsStorageWrite(STORAGE_KEYS.ENABLED, val);
    } else {
      _setStored(STORAGE_KEYS.ENABLED, val);
    }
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

  function _isGroqModel(m) {
    return !!(window.VienixAiModels && window.VienixAiModels.isGroqModel(m)) || (typeof m === 'string' && m.indexOf('groq:') === 0);
  }

  function _loadSaiDiscovered() {
    return (window.VienixAiModels && typeof window.VienixAiModels.loadDiscoveredCache === 'function')
      ? window.VienixAiModels.loadDiscoveredCache(STORAGE_KEYS.DISCOVERED_MODELS)
      : { gemini: [], groq: [] };
  }

  function _populateSaiModelSelect() {
    var modelSel = document.getElementById('sai-settings-model');
    if (!modelSel) return;
    var cur = loadModel();
    if (window.VienixAiModels && typeof window.VienixAiModels.populateSelectOptions === 'function') {
      window.VienixAiModels.populateSelectOptions(modelSel, cur, _loadSaiDiscovered());
    } else {
      modelSel.value = cur;
    }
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

  function bootstrapAudioOnce() {
    if (_getStored(STORAGE_KEYS.AUDIO_BOOT) === '1') return;
    try {
      var prefs = loadPrefs();
      if (!prefs.groqKeyEnc) {
        var rawSettings = localStorage.getItem('vienix_settings');
        if (rawSettings) {
          var parsedSettings = JSON.parse(rawSettings);
          if (parsedSettings && parsedSettings.groqKey) {
            savePrefs({ groqKeyEnc: _b64e(String(parsedSettings.groqKey).trim()) });
          }
        }
      }
    } catch (_) {}
    _setStored(STORAGE_KEYS.AUDIO_BOOT, '1');
  }

  function getStandaloneGroqKey() {
    var prefs = loadPrefs();
    return prefs.groqKeyEnc ? _b64d(prefs.groqKeyEnc).trim() : '';
  }

  function setStandaloneGroqKey(val) {
    var clean = String(val || '').trim();
    savePrefs({ groqKeyEnc: clean ? _b64e(clean) : '' });
  }

  // ── Standalone Audio Helpers & Self-Contained Recorder ──
  function _formatDuration(sec) {
    var s = Math.max(0, Math.round(Number(sec) || 0));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
  }

  function _formatBytes(bytes) {
    var b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function _normalizeAudioMeta(blob, originalName) {
    var name = (originalName || '').trim() || ('recording_' + new Date().toISOString().slice(11, 19).replace(/:/g, '-') + '.webm');
    var extMatch = name.toLowerCase().match(/\.([a-z0-9]+)$/);
    var ext = extMatch ? extMatch[1] : '';
    var rawType = (blob && blob.type ? blob.type : '').toLowerCase().split(';')[0].trim();
    var extByMime = {
      'audio/webm': 'webm', 'video/webm': 'webm',
      'audio/mp4': 'm4a', 'video/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a',
      'audio/aac': 'aac', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
      'audio/wav': 'wav', 'audio/wave': 'wav', 'audio/x-wav': 'wav',
      'audio/ogg': 'ogg', 'application/ogg': 'ogg', 'audio/opus': 'ogg',
      'audio/flac': 'flac', 'audio/aiff': 'aiff'
    };
    var geminiMimeByExt = {
      webm: 'audio/webm', mp4: 'audio/mp4', m4a: 'audio/mp4', aac: 'audio/aac',
      mp3: 'audio/mp3', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
      flac: 'audio/flac', aiff: 'audio/aiff'
    };
    var resolvedExt = ext || extByMime[rawType] || 'webm';
    var geminiMime = geminiMimeByExt[resolvedExt] || (rawType && rawType.indexOf('audio/') === 0 ? rawType : 'audio/webm');
    var uploadName = extMatch ? name : (name + '.' + resolvedExt);
    return {
      fileName: uploadName,
      ext: resolvedExt,
      geminiMime: geminiMime,
      groqMime: rawType || geminiMime
    };
  }

  function _blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var res = String(reader.result || '');
        var idx = res.indexOf('base64,');
        resolve(idx !== -1 ? res.slice(idx + 7) : res);
      };
      reader.onerror = function () { reject(new Error('تعذر قراءة الملف الصوتي')); };
      reader.readAsDataURL(blob);
    });
  }

  function _probeAudioDuration(blob, fallbackSec) {
    return new Promise(function (resolve) {
      if (!blob) return resolve(fallbackSec || 0);
      var url = null;
      var done = false;
      var finish = function (val) {
        if (done) return;
        done = true;
        if (url) { try { URL.revokeObjectURL(url); } catch (_) {} }
        resolve(val || fallbackSec || 0);
      };
      try {
        url = URL.createObjectURL(blob);
        var audio = document.createElement('audio');
        audio.preload = 'metadata';
        audio.onloadedmetadata = function () {
          var d = Number(audio.duration);
          finish(isFinite(d) && d > 0 ? Math.round(d) : (fallbackSec || 0));
        };
        audio.onerror = function () { finish(fallbackSec || 0); };
        setTimeout(function () { finish(fallbackSec || 0); }, 1200);
        audio.src = url;
      } catch (_) {
        finish(fallbackSec || 0);
      }
    });
  }

  var _SaiRecorder = {
    mediaStream: null,
    recorder: null,
    chunks: [],
    startedAt: 0,
    accumulatedMs: 0,
    tickTimer: null,
    rafId: null,
    audioCtx: null,
    analyser: null,
    callbacks: null,
    selectedMime: '',

    getSupportedMimeType: function () {
      if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
      var list = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/aac', 'audio/ogg;codecs=opus', 'audio/ogg'];
      for (var i = 0; i < list.length; i++) {
        try { if (MediaRecorder.isTypeSupported(list[i])) return list[i]; } catch (_) {}
      }
      return '';
    },

    isRecording: function () {
      return !!(this.recorder && (this.recorder.state === 'recording' || this.recorder.state === 'paused'));
    },

    isPaused: function () {
      return !!(this.recorder && this.recorder.state === 'paused');
    },

    getElapsedSec: function () {
      var runningMs = (this.recorder && this.recorder.state === 'recording') ? (Date.now() - this.startedAt) : 0;
      return Math.max(0, Math.round((this.accumulatedMs + runningMs) / 1000));
    },

    _cleanup: function () {
      if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = null; }
      if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = null; }
      if (this.mediaStream) {
        try { this.mediaStream.getTracks().forEach(function (t) { t.stop(); }); } catch (_) {}
        this.mediaStream = null;
      }
      if (this.audioCtx) {
        try { this.audioCtx.close(); } catch (_) {}
        this.audioCtx = null;
        this.analyser = null;
      }
    },

    start: async function (callbacks) {
      if (this.isRecording()) return;
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
        throw new Error('المتصفح الحالي لا يدعم التسجيل الصوتي المباشر');
      }
      this.callbacks = callbacks || {};
      this.chunks = [];
      this.accumulatedMs = 0;

      var stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (err) {
        if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
          throw new Error('تم رفض إذن الميكروفون — اسمح بالوصول من إعدادات المتصفح');
        }
        throw new Error('تعذر تشغيل الميكروفون: ' + (err && err.message ? err.message : ''));
      }

      this.mediaStream = stream;
      var mime = this.getSupportedMimeType();
      this.selectedMime = mime;
      var rec;
      try {
        rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (_) {
        rec = new MediaRecorder(stream);
        this.selectedMime = rec.mimeType || '';
      }

      var self = this;
      this.recorder = rec;
      rec.ondataavailable = function (ev) {
        if (ev.data && ev.data.size > 0) self.chunks.push(ev.data);
      };

      try {
        var AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          this.audioCtx = new AudioCtx();
          var src = this.audioCtx.createMediaStreamSource(stream);
          var an = this.audioCtx.createAnalyser();
          an.fftSize = 64;
          src.connect(an);
          this.analyser = an;
          var bins = new Uint8Array(an.frequencyBinCount);
          var pump = function () {
            if (!self.analyser || !self.recorder || self.recorder.state === 'inactive') return;
            if (self.recorder.state === 'recording') {
              self.analyser.getByteFrequencyData(bins);
              var avg = 0;
              for (var i = 0; i < bins.length; i++) avg += bins[i];
              avg = avg / (bins.length || 1);
              if (self.callbacks.onLevel) self.callbacks.onLevel(Math.min(1, avg / 95), bins);
            } else if (self.callbacks.onLevel) {
              self.callbacks.onLevel(0.05, null);
            }
            self.rafId = requestAnimationFrame(pump);
          };
          this.rafId = requestAnimationFrame(pump);
        }
      } catch (_) {}

      this.startedAt = Date.now();
      rec.start();
      this.tickTimer = setInterval(function () {
        if (self.callbacks && self.callbacks.onTick) self.callbacks.onTick(self.getElapsedSec());
      }, 300);
      if (this.callbacks.onTick) this.callbacks.onTick(0);
    },

    pause: function () {
      if (!this.recorder || this.recorder.state !== 'recording' || typeof this.recorder.pause !== 'function') return false;
      this.accumulatedMs += Date.now() - this.startedAt;
      this.recorder.pause();
      return true;
    },

    resume: function () {
      if (!this.recorder || this.recorder.state !== 'paused' || typeof this.recorder.resume !== 'function') return false;
      this.startedAt = Date.now();
      this.recorder.resume();
      return true;
    },

    stop: function () {
      var self = this;
      if (!this.recorder) return Promise.resolve(null);
      var rec = this.recorder;
      if (rec.state === 'recording') this.accumulatedMs += Date.now() - this.startedAt;
      var approxSec = Math.max(1, Math.round(this.accumulatedMs / 1000));

      return new Promise(function (resolve, reject) {
        rec.onstop = async function () {
          var finalMime = rec.mimeType || self.selectedMime || 'audio/webm';
          var chunks = self.chunks.slice();
          self.chunks = [];
          self.recorder = null;
          self._cleanup();
          var blob = new Blob(chunks, { type: finalMime });
          if (!blob.size) return reject(new Error('التسجيل فارغ، تأكد من الميكروفون وحاول مجدداً'));
          var ext = finalMime.indexOf('mp4') !== -1 || finalMime.indexOf('aac') !== -1 ? 'm4a' : (finalMime.indexOf('ogg') !== -1 ? 'ogg' : 'webm');
          var norm = _normalizeAudioMeta(blob, 'تسجيل_' + _formatDuration(approxSec).replace(':', '-') + '.' + ext);
          var dur = await _probeAudioDuration(blob, approxSec);
          resolve({
            blob: blob,
            mimeType: norm.geminiMime,
            groqMime: norm.groqMime,
            fileName: norm.fileName,
            sizeBytes: blob.size,
            durationSec: dur
          });
        };
        rec.onerror = function () {
          self.chunks = [];
          self.recorder = null;
          self._cleanup();
          reject(new Error('تعذر إنهاء التسجيل الصوتي'));
        };
        try {
          if (rec.state !== 'inactive') rec.stop();
          else rec.onstop();
        } catch (err) {
          self._cleanup();
          reject(err);
        }
      });
    },

    cancel: function () {
      if (!this.recorder) { this._cleanup(); return; }
      var rec = this.recorder;
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      try { if (rec.state !== 'inactive') rec.stop(); } catch (_) {}
      this.chunks = [];
      this.recorder = null;
      this._cleanup();
    }
  };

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

  function _buildAudioTaskPrompt(preset, question, transcript) {
    var tasks = {
      verbatim: 'المطلوب: تفريغ صوتي حرفي ودقيق للمحتوى بنفس لغته الأصلية مع علامات الترقيم وتقسيم واضح دون مقدمات.',
      structured: 'المطلوب: تحويل المقطع الصوتي إلى ملاحظة Markdown منظّمة بعناوين `#` و`##` ونقاط مرتبة وقوائم مهام `- [ ]` إن وجدت.',
      mermaid: 'المطلوب: تلخيص المحتوى الصوتي بـ Markdown متبوعاً بمخطط ```mermaid (mindmap أو flowchart TD).',
      timestamps: 'المطلوب: فهرس وطوابع زمنية `[mm:ss]` لأبرز نقاط المقطع الصوتي وخلاصة سريعة.',
      lang_card: 'المطلوب: تحويل المحتوى إلى بطاقة تعلم لغة (الجمل الأجنبية في أسطر مستقلة + الترجمة والشرح بالعربية).',
      free: question || 'استمع إلى المقطع الصوتي ولخّص أهم ما ورد فيه وأجب بوضوح ومباشرة.'
    };
    var core = tasks[preset] || tasks.free;
    if (question && preset !== 'free') core += '\n\nطلب إضافي من المستخدم:\n' + question;
    if (transcript) {
      return 'أنت مساعد ذكي خبير تدعم Markdown وترد بالعربية.\n--- النص المفرّغ من الصوت ---\n' + transcript + '\n--- نهاية النص المفرّغ ---\n\n' + core;
    }
    return 'أنت مساعد ذكي خبير تدعم Markdown وترد بالعربية.\nاستمع إلى المقطع الصوتي المرفق بدقة ونفّذ المطلوب التالي:\n\n' + core;
  }

  async function _uploadAudioToGeminiFilesAPI(blob, mimeType, fileName, apiKey, signal, onProgress) {
    if (onProgress) onProgress('جاري رفع الملف الصوتي لـ Gemini (' + _formatBytes(blob.size) + ')...');
    var boundary = 'sai_boundary_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    var head =
      '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify({ file: { display_name: fileName || 'sai_audio' } }) +
      '\r\n--' + boundary + '\r\nContent-Type: ' + (mimeType || 'audio/mp3') + '\r\n\r\n';
    var tail = '\r\n--' + boundary + '--';
    var upRes = await fetch(GEMINI_UPLOAD_URL + '?uploadType=multipart&key=' + encodeURIComponent(apiKey.trim()), {
      method: 'POST',
      signal: signal,
      headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
      body: new Blob([head, blob, tail])
    });
    if (!upRes.ok) throw new Error('فشل رفع الملف الصوتي (' + upRes.status + ')');
    var info = await upRes.json();
    var fileObj = info && info.file ? info.file : info;
    if (!fileObj || !fileObj.uri) throw new Error('استجابة غير مكتملة بعد الرفع');
    var state = fileObj.state || 'ACTIVE';
    var tries = 0;
    while (state === 'PROCESSING' && tries < 20) {
      if (signal && signal.aborted) throw new Error('تم إيقاف الطلب.');
      await new Promise(function (r) { setTimeout(r, 1000); });
      var chk = await fetch(GEMINI_API_BASE + '/' + fileObj.name + '?key=' + encodeURIComponent(apiKey.trim()), { signal: signal });
      if (chk.ok) {
        var chkData = await chk.json();
        state = chkData.state || 'ACTIVE';
      } else break;
      tries++;
    }
    if (state === 'FAILED') throw new Error('تعذر معالجة صيغة الملف الصوتي في Gemini');
    return { fileUri: fileObj.uri, remoteName: fileObj.name };
  }

  async function _callGroqWhisperStandalone(blob, meta, groqKey, signal, onProgress) {
    if (!groqKey) throw new Error('مفتاح Groq API غير مضبوط في إعدادات «إسأل AI»');
    if (blob.size > GROQ_WHISPER_MAX_BYTES) {
      throw new Error('حجم الملف (' + _formatBytes(blob.size) + ') يتجاوز حد Groq المجاني (25 MB) — اختر محرك Gemini.');
    }
    var models = ['whisper-large-v3-turbo', 'whisper-large-v3'];
    var lastErr = null;
    for (var i = 0; i < models.length; i++) {
      var m = models[i];
      if (onProgress) onProgress('جاري التفريغ الصوتي عبر Groq (' + m + ')...');
      var fd = new FormData();
      fd.append('file', blob, meta.fileName);
      fd.append('model', m);
      fd.append('response_format', 'verbose_json');
      fd.append('timestamp_granularities[]', 'segment');
      var res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        signal: signal,
        headers: { 'Authorization': 'Bearer ' + groqKey },
        body: fd
      });
      if (res.ok) {
        var data = await res.json();
        var plain = (data && data.text ? String(data.text) : '').trim();
        var segs = Array.isArray(data && data.segments) ? data.segments : [];
        var timeline = segs.length
          ? segs.map(function (seg) { return '**[' + _formatDuration(seg.start) + ']** ' + String(seg.text || '').trim(); }).join('\n\n')
          : plain;
        return { text: plain, timelineText: timeline };
      }
      var errBody = {};
      try { errBody = await res.json(); } catch (_) {}
      lastErr = new Error((errBody.error && errBody.error.message) || ('خطأ Groq ' + res.status));
      if (res.status === 401 || res.status === 403 || res.status === 413) throw lastErr;
    }
    throw lastErr || new Error('تعذر التفريغ الصوتي عبر Groq');
  }

  async function _callGroqChatFallback(prompt, groqKey, signal, onProgress) {
    if (onProgress) onProgress('جاري التنسيق عبر Groq LLM...');
    if (window.VienixAiModels && typeof window.VienixAiModels.callGroqTextWithFallback === 'function') {
      return window.VienixAiModels.callGroqTextWithFallback({
        apiKey: groqKey,
        prompt: prompt,
        systemPrompt: 'أنت مساعد ذكي تدعم Markdown بالكامل وترد بالعربية بدقة.',
        temperature: 0.4,
        maxTokens: 4096,
        signal: signal
      });
    }
    var res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      signal: signal,
      headers: { 'Authorization': 'Bearer ' + groqKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.4,
        max_tokens: 4096,
        messages: [
          { role: 'system', content: 'أنت مساعد ذكي تدعم Markdown بالكامل وترد بالعربية بدقة.' },
          { role: 'user', content: prompt }
        ]
      })
    });
    if (!res.ok) {
      var errBody = {};
      try { errBody = await res.json(); } catch (_) {}
      throw new Error((errBody.error && errBody.error.message) || ('خطأ Groq Chat ' + res.status));
    }
    var data = await res.json();
    var txt = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!txt) throw new Error('استجابة فارغة من Groq LLM');
    return txt;
  }

  async function _analyzeStandaloneAudio(params) {
    var blob = params.blob;
    var meta = _normalizeAudioMeta(blob, params.fileName);
    var preset = params.preset || 'structured';
    var question = params.question || '';
    var prefs = loadPrefs();
    var engine = params.engine || prefs.audioEngine || 'auto';
    var geminiKeys = loadKeys();
    var groqKey = getStandaloneGroqKey();
    var signal = params.signal;
    var onProgress = params.onProgress;

    if (engine === 'auto') {
      if (groqKey && geminiKeys.length) {
        engine = (preset === 'verbatim' || preset === 'timestamps' || blob.size > 6 * 1024 * 1024) && blob.size <= GROQ_WHISPER_MAX_BYTES ? 'hybrid' : 'gemini';
      } else if (geminiKeys.length) {
        engine = 'gemini';
      } else if (groqKey) {
        engine = 'groq';
      } else {
        throw new Error('أضف مفتاح Gemini API أو Groq API في إعدادات «إسأل AI» المستقلة');
      }
    }

    if (engine === 'groq' || (engine === 'hybrid' && groqKey)) {
      if (!groqKey) throw new Error('مفتاح Groq API غير مضبوط في إعدادات «إسأل AI»');
      var wRes = await _callGroqWhisperStandalone(blob, meta, groqKey, signal, onProgress);
      var richTranscript = wRes.timelineText || wRes.text;
      if (preset === 'verbatim' && !question) {
        return { text: wRes.text, engineUsed: 'Groq Whisper', transcript: richTranscript, modelUsed: 'whisper-large-v3' };
      }
      if (preset === 'timestamps' && !question) {
        return { text: richTranscript, engineUsed: 'Groq Whisper [mm:ss]', transcript: richTranscript, modelUsed: 'whisper-large-v3' };
      }
      var postPrompt = _buildAudioTaskPrompt(preset, question, richTranscript);
      if (geminiKeys.length) {
        if (onProgress) onProgress('تم التفريغ ✓ جاري التنسيق عبر Gemini...');
        var gRes = await _callGeminiStandalone([{ role: 'user', parts: [{ text: postPrompt }] }], { signal: signal });
        return { text: gRes.text, engineUsed: 'هجين (Groq + Gemini)', transcript: richTranscript, modelUsed: gRes.modelUsed };
      }
      var gFallback = await _callGroqChatFallback(postPrompt, groqKey, signal, onProgress);
      return { text: gFallback, engineUsed: 'Groq Whisper + LLM', transcript: richTranscript, modelUsed: 'llama-3.3-70b' };
    }

    if (!geminiKeys.length) throw new Error('أضف مفتاح Gemini API في إعدادات «إسأل AI» أولاً');
    var audioPrompt = _buildAudioTaskPrompt(preset, question, '');
    if (blob.size <= GEMINI_INLINE_MAX_BYTES) {
      if (onProgress) onProgress('جاري إرسال الصوت إلى Gemini للمعالجة...');
      var b64 = await _blobToBase64(blob);
      var gemRes = await _callGeminiStandalone([
        { role: 'user', parts: [{ text: audioPrompt }, { inline_data: { mime_type: meta.geminiMime, data: b64 } }] }
      ], { signal: signal });
      return { text: gemRes.text, engineUsed: 'Gemini Audio', transcript: '', modelUsed: gemRes.modelUsed };
    }

    // Large audio (>14MB) via Gemini Files API using standalone keys + cleanup
    var startIdx = getKeyIndex() % geminiKeys.length;
    var lastErr = null;
    for (var attempt = 0; attempt < geminiKeys.length; attempt++) {
      var ki = (startIdx + attempt) % geminiKeys.length;
      var apiKey = geminiKeys[ki];
      var uploaded = null;
      try {
        uploaded = await _uploadAudioToGeminiFilesAPI(blob, meta.geminiMime, meta.fileName, apiKey, signal, onProgress);
        if (onProgress) onProgress('جاري تحليل الملف الصوتي الكبير عبر Gemini...');
        var largeRes = await _callGeminiStandalone([
          { role: 'user', parts: [{ text: audioPrompt }, { file_data: { mime_type: meta.geminiMime, file_uri: uploaded.fileUri } }] }
        ], { signal: signal, pinnedApiKey: apiKey });
        return { text: largeRes.text, engineUsed: 'Gemini Files API', transcript: '', modelUsed: largeRes.modelUsed };
      } catch (e) {
        if (e && e.message === 'تم إيقاف الطلب.') throw e;
        lastErr = e;
      } finally {
        if (uploaded && uploaded.remoteName) {
          fetch(GEMINI_API_BASE + '/' + uploaded.remoteName + '?key=' + encodeURIComponent(apiKey.trim()), { method: 'DELETE' }).catch(function () {});
        }
      }
    }
    throw lastErr || new Error('تعذر تحليل الملف الصوتي الكبير');
  }

  // ── Self-Contained Gemini REST Client ──
  function _buildConversationContents(messages, currentImages) {
    var prefs = loadPrefs();
    var useMem = prefs.memoryEnabled !== false;
    var cleanMsgs = (messages || []).filter(function (m) {
      return m && !m.isError && (m.content || (m.images && m.images.length) || m.audioTranscript);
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
      var combinedText = m.content ? String(m.content) : '';
      if (m.audioTranscript) {
        combinedText += (combinedText ? '\n\n' : '') + '--- النص المفرّغ من المقطع الصوتي ---\n' + m.audioTranscript;
      }
      if (combinedText) {
        parts.push({ text: combinedText });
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
    var prefs = loadPrefs();
    var preferredModel = loadModel() || DEFAULT_MODEL;
    var sysText = String(prefs.systemPrompt || DEFAULT_SYSTEM_PROMPT).trim();

    var hasAudioPayload = !opts.forceGemini && Array.isArray(contents) && contents.some(function (msg) {
      return msg && Array.isArray(msg.parts) && msg.parts.some(function (p) {
        return p && (
          p.file_data ||
          (p.inline_data && String(p.inline_data.mime_type || '').indexOf('audio/') === 0)
        );
      });
    });

    if (_isGroqModel(preferredModel) && !hasAudioPayload && !opts.forceGemini) {
      var groqKey = opts.pinnedGroqKey || getStandaloneGroqKey();
      if (!groqKey) {
        return Promise.reject(new Error('يرجى إضافة مفتاح Groq API في إعدادات «إسأل AI» المستقلة أولاً'));
      }
      if (window.VienixAiModels && typeof window.VienixAiModels.callGroqChat === 'function') {
        return window.VienixAiModels.callGroqChat({
          apiKey: groqKey,
          model: preferredModel,
          systemPrompt: sysText,
          messages: contents,
          temperature: typeof prefs.temperature === 'number' ? prefs.temperature : 0.65,
          maxTokens: prefs.maxTokens || 4096,
          signal: opts.signal,
          requireImageSupport: true,
          onModelUnavailable: function (rawUnavailable) {
            if (typeof window.VienixAiModels.markGroqModelUnavailable === 'function') {
              window.VienixAiModels.markGroqModelUnavailable(STORAGE_KEYS.DISCOVERED_MODELS, rawUnavailable);
              _populateSaiModelSelect();
            }
          }
        });
      }
      return Promise.reject(new Error('محرك نماذج Groq غير متاح حالياً'));
    }

    if (_isGroqModel(preferredModel) && (hasAudioPayload || opts.forceGemini)) {
      preferredModel = DEFAULT_MODEL;
    }

    var keys = opts.pinnedApiKey ? [opts.pinnedApiKey] : loadKeys();
    if (!keys.length) {
      return Promise.reject(new Error('يرجى إضافة مفتاح Gemini API من إعدادات «إسأل AI» المستقلة أولاً'));
    }

    var modelsToTry = [preferredModel].concat(CANDIDATE_MODELS.filter(function (m) { return m !== preferredModel; }));
    var totalKeys = keys.length;
    var startIdx = opts.pinnedApiKey ? 0 : (getKeyIndex() % totalKeys);
    var lastErr = null;

    var payloadBody = {
      contents: contents,
      generationConfig: {
        temperature: typeof prefs.temperature === 'number' ? prefs.temperature : 0.65,
        maxOutputTokens: prefs.maxTokens || 4096
      }
    };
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
              '<button type="button" class="sai-model-pill" id="sai-model-badge" aria-haspopup="listbox" aria-expanded="false" title="انقر لتبديل نموذج الذكاء الاصطناعي (Gemini / Groq)">Gemini 2.5 Flash</button>' +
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
            '<div class="sai-audio-staging" id="sai-audio-staging"></div>' +
            '<div class="sai-staged-strip" id="sai-staged-strip"></div>' +
            '<div class="sai-input-bar">' +
              '<div class="sai-input-tools">' +
                '<button type="button" class="sai-attach-btn" id="sai-attach-img-btn" title="إرفاق صورة للسؤال">' +
                  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                    '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>' +
                    '<circle cx="8.5" cy="8.5" r="1.5"></circle>' +
                    '<polyline points="21 15 16 10 5 21"></polyline>' +
                  '</svg>' +
                '</button>' +
                '<button type="button" class="sai-attach-btn" id="sai-attach-audio-btn" title="رفع ملف صوتي للتحليل والتفريغ (MP3, WAV, M4A, WebM...)">' +
                  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                    '<path d="M9 18V5l12-2v13"></path>' +
                    '<circle cx="6" cy="18" r="3"></circle>' +
                    '<circle cx="18" cy="16" r="3"></circle>' +
                  '</svg>' +
                '</button>' +
                '<button type="button" class="sai-attach-btn" id="sai-mic-btn" title="تسجيل صوتي مباشر من الميكروفون">' +
                  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                    '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"></path>' +
                    '<path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>' +
                    '<line x1="12" y1="19" x2="12" y2="22"></line>' +
                  '</svg>' +
                '</button>' +
              '</div>' +
              '<input type="file" id="sai-img-file-input" accept="image/*" multiple style="display:none;">' +
              '<input type="file" id="sai-audio-file-input" accept="audio/*,.mp3,.wav,.m4a,.ogg,.webm,.aac,.flac" style="display:none;">' +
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
              '<label class="sai-hint" for="sai-settings-model">نموذج الذكاء الاصطناعي الخاص بـ «إسأل AI» (Gemini / Groq)</label>' +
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
              '<h5>🎙️ الإدخال والتفريغ الصوتي الخاص بـ «إسأل AI»</h5>' +
              '<p class="sai-hint">إعدادات الصوت ومفتاح Groq Whisper هنا مستقلة تماماً عن إعدادات الصوت في المحرر.</p>' +
              '<label class="sai-hint" for="sai-settings-audio-engine">محرك معالجة الصوت</label>' +
              '<select class="sai-field-select" id="sai-settings-audio-engine">' +
                '<option value="auto">تلقائي ذكي (Gemini / Groq وفق المتوفر)</option>' +
                '<option value="hybrid">هجين (تفريغ Groq Whisper + تنسيق Gemini)</option>' +
                '<option value="gemini">Gemini مباشر (يسمع الصوت والنبرة)</option>' +
                '<option value="groq">Groq Whisper (تفريغ فائق السرعة)</option>' +
              '</select>' +
              '<label class="sai-hint" for="sai-settings-groq-key">مفتاح Groq API الخاص بـ «إسأل AI» (اختياري)</label>' +
              '<div class="sai-field-row">' +
                '<input type="password" class="sai-field-input" id="sai-settings-groq-key" placeholder="gsk_... مفتاح Groq خاص">' +
                '<button type="button" class="sai-mini-btn" id="sai-settings-toggle-groq-vis" title="إظهار/إخفاء">👁️</button>' +
                '<button type="button" class="sai-mini-btn is-primary" id="sai-settings-save-groq">حفظ</button>' +
                '<button type="button" class="sai-mini-btn" id="sai-settings-test-groq">✓ اختبار</button>' +
              '</div>' +
              '<div id="sai-import-legacy-groq-wrap" style="display:none;">' +
                '<button type="button" class="sai-mini-btn" id="sai-settings-import-legacy-groq">📋 استيراد نسخة من مفتاح Groq في المحرر</button>' +
              '</div>' +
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
    document.getElementById('sai-model-badge').addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (!window.VienixAiModels || typeof window.VienixAiModels.openModelPopover !== 'function') {
        toggleSettingsView(true);
        return;
      }
      var badgeBtn = this;
      var overlayEl = document.getElementById('standalone-ai-overlay');
      var gKeys = loadKeys();
      var groqKey = getStandaloneGroqKey();
      var cachedSai = _loadSaiDiscovered();
      var isSaiGroqSynced = !!(groqKey && window.VienixAiModels.isGroqCacheValidForKey && window.VienixAiModels.isGroqCacheValidForKey(cachedSai, groqKey));
      window.VienixAiModels.openModelPopover({
        triggerEl: badgeBtn,
        hostOverlayEl: overlayEl || document.body,
        currentModel: loadModel(),
        hasGeminiKey: gKeys.length > 0,
        hasGroqKey: !!groqKey,
        isGroqSyncedForKey: isSaiGroqSynced,
        discovered: cachedSai,
        onSelect: function (chosenId) {
          saveModel(chosenId);
          var label = window.VienixAiModels.getDisplayName(chosenId, _loadSaiDiscovered());
          var needsGroq = _isGroqModel(chosenId) && !getStandaloneGroqKey();
          var needsGemini = !_isGroqModel(chosenId) && loadKeys().length === 0;
          if (needsGroq) {
            showToast('تم اختيار ' + label + ' — أضف مفتاح Groq في إعدادات «إسأل AI» لتشغيله', true);
          } else if (needsGemini) {
            showToast('تم اختيار ' + label + ' — أضف مفتاح Gemini في إعدادات «إسأل AI» لتشغيله', true);
          } else {
            showToast('تم التبديل إلى ' + label + ' ✓');
          }
        },
        onAutoSyncGroq: function (updateMenu, finishFail) {
          window.VienixAiModels.refreshDiscoveredModels({
            storageKey: STORAGE_KEYS.DISCOVERED_MODELS,
            groqKey: groqKey || ''
          }).then(function (next) {
            _populateSaiModelSelect();
            updateMenu(next);
          }).catch(function () {
            if (typeof finishFail === 'function') finishFail();
          });
        },
        onRefresh: function (updateMenu, finishBusy) {
          window.VienixAiModels.refreshDiscoveredModels({
            storageKey: STORAGE_KEYS.DISCOVERED_MODELS,
            geminiKey: gKeys[0] || '',
            groqKey: groqKey || ''
          }).then(function (next) {
            _populateSaiModelSelect();
            updateMenu(next);
            showToast('تم تحديث قائمة النماذج المتاحة ✓');
          }).catch(function () {
            showToast('تعذر تحديث بعض النماذج حالياً', true);
          }).finally(finishBusy);
        },
        onOpenGeminiSettings: function () {
          toggleSettingsView(true);
          setTimeout(function () {
            var el = document.getElementById('sai-settings-new-key');
            if (el) { try { el.focus(); } catch (_) {} }
          }, 80);
        },
        onOpenGroqSettings: function () {
          toggleSettingsView(true);
          setTimeout(function () {
            var el = document.getElementById('sai-settings-groq-key');
            if (el) { try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.focus(); } catch (_) {} }
          }, 80);
        },
        footerActionLabel: '⚙️ إعدادات «إسأل AI» والمفاتيح',
        onFooterAction: function () {
          toggleSettingsView(true);
        }
      });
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

    // Voice & Audio attachments (100% isolated inside Standalone AI)
    var audioBtn = document.getElementById('sai-attach-audio-btn');
    var audioInp = document.getElementById('sai-audio-file-input');
    var micBtn = document.getElementById('sai-mic-btn');
    audioBtn.addEventListener('click', function () {
      if (_SaiRecorder.isRecording()) {
        showToast('أوقف التسجيل الجاري أولاً قبل اختيار ملف صوتي', true);
        return;
      }
      audioInp.value = '';
      audioInp.click();
    });
    audioInp.addEventListener('change', handleAudioFilePicked);
    micBtn.addEventListener('click', toggleRecording);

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
    document.getElementById('sai-settings-audio-engine').addEventListener('change', function () {
      savePrefs({ audioEngine: this.value || 'auto' });
      renderAudioStagingUI();
    });
    document.getElementById('sai-settings-toggle-groq-vis').addEventListener('click', function () {
      var gInp = document.getElementById('sai-settings-groq-key');
      if (gInp) gInp.type = gInp.type === 'password' ? 'text' : 'password';
    });
    document.getElementById('sai-settings-save-groq').addEventListener('click', function () {
      var gInp = document.getElementById('sai-settings-groq-key');
      if (!gInp) return;
      setStandaloneGroqKey(gInp.value);
      syncInlineSettingsValues();
      showToast('تم حفظ مفتاح Groq الخاص بـ «إسأل AI» ✓');
    });
    document.getElementById('sai-settings-test-groq').addEventListener('click', testStandaloneGroqKey);
    document.getElementById('sai-settings-import-legacy-groq').addEventListener('click', importGroqCopyFromLegacy);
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
      modelBadge.textContent = (window.VienixAiModels && typeof window.VienixAiModels.getDisplayName === 'function')
        ? window.VienixAiModels.getDisplayName(m, _loadSaiDiscovered())
        : (MODEL_LABELS[m] || m);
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
      var hasKeys = loadKeys().length > 0 || !!getStandaloneGroqKey();
      var emptyDiv = document.createElement('div');
      emptyDiv.className = 'sai-empty';
      var setupHtml = hasKeys
        ? ''
        : '<div class="sai-setup-banner">' +
            '<span class="sai-setup-banner-text">⚠️ أضف مفتاح Gemini API أو Groq API الخاص بهذه الشاشة للبدء</span>' +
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

      if (m.role === 'user' && m.audioMeta) {
        var pill = document.createElement('div');
        pill.className = 'sai-audio-pill';
        var pHead = document.createElement('div');
        pHead.className = 'sai-audio-pill-head';
        pHead.innerHTML =
          '<span>🎙️ ' + _escapeHtml(m.audioMeta.name || 'تسجيل صوتي') + '</span>' +
          '<span>' + _escapeHtml(_formatDuration(m.audioMeta.durationSec)) + ' • ' + _escapeHtml(_formatBytes(m.audioMeta.sizeBytes)) + '</span>';
        pill.appendChild(pHead);
        var sessRec = m.audioMeta.clipId && _sessionAudioBlobs[m.audioMeta.clipId];
        if (sessRec && sessRec.objectUrl) {
          var audioEl = document.createElement('audio');
          audioEl.controls = true;
          audioEl.src = sessRec.objectUrl;
          pill.appendChild(audioEl);
        }
        bubble.appendChild(pill);
      }

      var textDiv = document.createElement('div');
      textDiv.className = 'sai-bubble-text';
      if (m.role === 'model' && !m.isError && typeof window.marked !== 'undefined') {
        try {
          var rawTxt = String(m.content || '');
          if (window.VienixAiModels && typeof window.VienixAiModels.cleanColorizedMarkdown === 'function') {
            rawTxt = window.VienixAiModels.cleanColorizedMarkdown(rawTxt);
          }
          textDiv.innerHTML = _sanitizeHtml(window.marked.parse(rawTxt));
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

  // ── Voice Recording & Audio Staging UI Helpers ──
  function clearStagedAudio() {
    _stagedAudio = null;
    var inp = document.getElementById('sai-input');
    if (inp) inp.placeholder = 'اسأل أي سؤال هنا...';
    renderAudioStagingUI();
  }

  function stageAudioBlob(item) {
    clearStagedAudio();
    var tempId = 'saud_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    var objUrl = URL.createObjectURL(item.blob);
    _stagedAudio = {
      tempId: tempId,
      blob: item.blob,
      mimeType: item.mimeType,
      groqMime: item.groqMime,
      fileName: item.fileName,
      sizeBytes: item.sizeBytes,
      durationSec: item.durationSec,
      objectUrl: objUrl
    };
    renderAudioStagingUI();
    var inp = document.getElementById('sai-input');
    if (inp) inp.placeholder = 'سؤالك عن الصوت أو «تحليل الآن»...';
  }

  async function handleAudioFilePicked(e) {
    var file = e.target && e.target.files && e.target.files[0];
    if (!file) return;
    var norm = _normalizeAudioMeta(file, file.name);
    var dur = await _probeAudioDuration(file, 0);
    stageAudioBlob({
      blob: file,
      mimeType: norm.geminiMime,
      groqMime: norm.groqMime,
      fileName: norm.fileName,
      sizeBytes: file.size,
      durationSec: dur
    });
  }

  async function toggleRecording() {
    if (_SaiRecorder.isRecording()) {
      try {
        var rec = await _SaiRecorder.stop();
        if (rec) stageAudioBlob(rec);
        else renderAudioStagingUI();
      } catch (err) {
        renderAudioStagingUI();
        showToast(err && err.message ? err.message : 'تعذر إنهاء التسجيل', true);
      }
      return;
    }

    try {
      await _SaiRecorder.start({
        onTick: function (sec) {
          var tEl = document.getElementById('sai-rec-timer');
          if (tEl) tEl.textContent = _formatDuration(sec);
        },
        onLevel: function (level, bins) {
          var bars = document.querySelectorAll('#sai-waveform .sai-wave-bar');
          bars.forEach(function (bar, i) {
            var v = bins && bins.length ? (bins[i % bins.length] / 255) : level;
            var h = Math.max(4, Math.min(24, Math.round(4 + v * 20)));
            bar.style.height = h + 'px';
          });
        }
      });
      renderAudioStagingUI();
    } catch (err) {
      renderAudioStagingUI();
      showToast(err && err.message ? err.message : 'تعذر تشغيل الميكروفون', true);
    }
  }

  function renderAudioStagingUI() {
    var box = document.getElementById('sai-audio-staging');
    var micBtn = document.getElementById('sai-mic-btn');
    if (!box) return;

    var recording = _SaiRecorder.isRecording();
    if (micBtn) {
      micBtn.classList.toggle('is-recording', recording);
      micBtn.classList.toggle('has-audio', !!_stagedAudio && !recording);
    }

    if (recording) {
      var barsHtml = '';
      for (var i = 0; i < 16; i++) barsHtml += '<span class="sai-wave-bar"></span>';
      box.innerHTML =
        '<div class="sai-rec-banner">' +
          '<span class="sai-rec-dot ' + (_SaiRecorder.isPaused() ? 'is-paused' : '') + '"></span>' +
          '<span class="sai-rec-timer" id="sai-rec-timer">' + _formatDuration(_SaiRecorder.getElapsedSec()) + '</span>' +
          '<div class="sai-waveform" id="sai-waveform">' + barsHtml + '</div>' +
          '<div class="sai-rec-ctrls">' +
            '<button type="button" class="sai-mini-btn" id="sai-rec-pause">' + (_SaiRecorder.isPaused() ? '▶ استئناف' : '⏸ مؤقت') + '</button>' +
            '<button type="button" class="sai-clear-all-btn" id="sai-rec-stop">⏹ إنهاء وتجهيز</button>' +
            '<button type="button" class="sai-mini-btn" id="sai-rec-cancel" title="إلغاء">✕</button>' +
          '</div>' +
        '</div>';
      box.classList.add('is-visible');
      box.querySelector('#sai-rec-pause').onclick = function () {
        if (_SaiRecorder.isPaused()) _SaiRecorder.resume();
        else _SaiRecorder.pause();
        renderAudioStagingUI();
      };
      box.querySelector('#sai-rec-stop').onclick = toggleRecording;
      box.querySelector('#sai-rec-cancel').onclick = function () {
        _SaiRecorder.cancel();
        renderAudioStagingUI();
      };
      return;
    }

    if (!_stagedAudio) {
      box.classList.remove('is-visible');
      box.innerHTML = '';
      return;
    }

    var prefs = loadPrefs();
    var presetBtns = Object.keys(AUDIO_PRESET_LABELS).map(function (pid) {
      return '<button type="button" class="sai-preset-chip ' + (_selectedAudioPreset === pid ? 'is-active' : '') + '" data-preset="' + pid + '">' + _escapeHtml(AUDIO_PRESET_LABELS[pid]) + '</button>';
    }).join('');

    box.innerHTML =
      '<div class="sai-audio-card">' +
        '<div class="sai-audio-card-top">' +
          '<div class="sai-audio-meta">' +
            '<span>🎙️</span>' +
            '<div class="sai-audio-info">' +
              '<span class="sai-audio-name">' + _escapeHtml(_stagedAudio.fileName) + '</span>' +
              '<span class="sai-audio-sub">' + _escapeHtml(_formatDuration(_stagedAudio.durationSec) + ' • ' + _formatBytes(_stagedAudio.sizeBytes)) + '</span>' +
            '</div>' +
          '</div>' +
          '<button type="button" class="sai-mini-btn" id="sai-audio-clear" title="إزالة المقطع">✕</button>' +
        '</div>' +
        '<audio class="sai-audio-player" controls src="' + _stagedAudio.objectUrl + '"></audio>' +
        '<div class="sai-preset-row">' + presetBtns + '</div>' +
        '<div class="sai-audio-footer">' +
          '<select class="sai-field-select" id="sai-staged-engine" style="width:auto; padding:5px 10px; font-size:12px;">' +
            '<option value="auto" ' + (prefs.audioEngine === 'auto' ? 'selected' : '') + '>تلقائي ذكي</option>' +
            '<option value="hybrid" ' + (prefs.audioEngine === 'hybrid' ? 'selected' : '') + '>هجين (Groq+Gemini)</option>' +
            '<option value="gemini" ' + (prefs.audioEngine === 'gemini' ? 'selected' : '') + '>Gemini مباشر</option>' +
            '<option value="groq" ' + (prefs.audioEngine === 'groq' ? 'selected' : '') + '>Groq Whisper</option>' +
          '</select>' +
          '<button type="button" class="sai-mini-btn is-primary" id="sai-audio-analyze-now">⚡ تحليل الآن</button>' +
        '</div>' +
      '</div>';
    box.classList.add('is-visible');

    box.querySelectorAll('.sai-preset-chip').forEach(function (btn) {
      btn.addEventListener('click', function () {
        _selectedAudioPreset = btn.getAttribute('data-preset') || 'structured';
        renderAudioStagingUI();
      });
    });
    box.querySelector('#sai-staged-engine').addEventListener('change', function () {
      savePrefs({ audioEngine: this.value || 'auto' });
      syncInlineSettingsValues();
    });
    box.querySelector('#sai-audio-clear').addEventListener('click', clearStagedAudio);
    box.querySelector('#sai-audio-analyze-now').addEventListener('click', sendMessage);
  }

  function startNewChat() {
    abortActiveRequestSilently();
    _SaiRecorder.cancel();
    _renamingSessionId = null;
    _draftMessages = [];
    _stagedImages = [];
    clearStagedAudio();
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
    var audioEngSel = document.getElementById('sai-settings-audio-engine');
    var groqInp = document.getElementById('sai-settings-groq-key');
    var memChk = document.getElementById('sai-settings-memory-enabled');
    var limitSel = document.getElementById('sai-settings-history-limit');
    var tempSel = document.getElementById('sai-settings-temp');
    var sysTa = document.getElementById('sai-settings-system-prompt');
    var visChk = document.getElementById('sai-settings-toolbar-visible');
    var prefs = loadPrefs();
    _populateSaiModelSelect();
    if (modelSel) modelSel.value = loadModel();
    if (audioEngSel) audioEngSel.value = prefs.audioEngine || 'auto';
    if (groqInp) groqInp.value = getStandaloneGroqKey();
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

    var legacyGroqWrap = document.getElementById('sai-import-legacy-groq-wrap');
    if (legacyGroqWrap) {
      var hasLegacyGroq = false;
      try {
        var rawSet = localStorage.getItem('vienix_settings');
        hasLegacyGroq = !!(rawSet && JSON.parse(rawSet).groqKey);
      } catch (_) {}
      legacyGroqWrap.style.display = (hasLegacyGroq && !getStandaloneGroqKey()) ? 'block' : 'none';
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
    if (_isGroqModel(model)) model = DEFAULT_MODEL;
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

  function importGroqCopyFromLegacy() {
    try {
      var raw = localStorage.getItem('vienix_settings');
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (parsed && parsed.groqKey) {
        setStandaloneGroqKey(parsed.groqKey);
        syncInlineSettingsValues();
        showToast('تم نسخ مفتاح Groq بنجاح — وأصبح مستقلاً الآن ✓');
      }
    } catch (_) {
      showToast('تعذر نسخ مفتاح Groq', true);
    }
  }

  function testStandaloneGroqKey() {
    var inp = document.getElementById('sai-settings-groq-key');
    var key = (inp && inp.value.trim()) || getStandaloneGroqKey();
    if (!key) {
      showToast('أدخل مفتاح Groq لاختباره أولاً', true);
      return;
    }
    showToast('جاري اختبار مفتاح Groq...');
    fetch('https://api.groq.com/openai/v1/models', {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + key }
    }).then(function (res) {
      if (res.ok) showToast('✅ مفتاح Groq الخاص يعمل بنجاح!');
      else showToast('❌ مفتاح Groq مرفوض (' + res.status + ')', true);
    }).catch(function (err) {
      showToast('تعذر الاتصال بـ Groq: ' + (err && err.message ? err.message : ''), true);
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

    var reqPromise = attempt.kind === 'audio'
      ? _analyzeStandaloneAudio({
          blob: attempt.blob,
          fileName: attempt.fileName,
          preset: attempt.preset,
          question: attempt.question,
          engine: attempt.engine,
          signal: _abortCtrl.signal,
          onProgress: function (statusMsg) {
            var lbl = document.getElementById('sai-typing-label');
            if (lbl) lbl.textContent = statusMsg;
          }
        })
      : _callGeminiStandalone(attempt.contents, { signal: _abortCtrl.signal });

    reqPromise.then(function (res) {
      if (mySeq !== _reqSeq) return;
      var sess = _sessions.find(function (s) { return s && s.id === attempt.sessionId; });
      if (!sess) return;

      // Save extracted audio transcript back on the user message so future turns & history remember it
      if (attempt.kind === 'audio' && res.transcript && attempt.userMsgIndex >= 0 && sess.messages[attempt.userMsgIndex]) {
        sess.messages[attempt.userMsgIndex].audioTranscript = res.transcript;
      }

      // Remove any trailing transient error bubbles before appending valid response
      while (sess.messages.length && sess.messages[sess.messages.length - 1].isError) {
        sess.messages.pop();
      }
      sess.messages.push({
        role: 'model',
        content: res.text,
        time: _formatTimeShort() + (res.engineUsed ? (' • ' + res.engineUsed) : ''),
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
    var audioToSend = _stagedAudio;
    if (!text && !imagesToSend.length && !audioToSend) return;
    if (_isLoading) return;

    if (inp) {
      inp.value = '';
      inp.style.height = 'auto';
      inp.placeholder = 'اسأل أي سؤال هنا...';
    }
    _stagedImages = [];
    renderStagedImages();
    if (audioToSend) {
      _stagedAudio = null;
      renderAudioStagingUI();
    }

    var preset = audioToSend ? _selectedAudioPreset : null;
    var presetLabel = preset ? (AUDIO_PRESET_LABELS[preset] || 'تحليل صوتي') : '';
    var displayText = text || (audioToSend ? ('🎙️ ' + presetLabel) : '');

    // Create or reuse active session cleanly
    var sess = getActiveSession();
    var nowIso = new Date().toISOString();
    if (!sess) {
      var newId = _makeId();
      var titleHint = text || (audioToSend ? (audioToSend.fileName || 'محادثة صوتية') : '');
      sess = {
        id: newId,
        title: audioToSend && !text ? ('🎙️ ' + titleHint.slice(0, 40)) : _autoTitleFromMessage(titleHint, imagesToSend.length > 0),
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
      content: displayText,
      time: _formatTimeShort(),
      ts: Date.now()
    };
    if (imagesToSend.length) {
      userMsg.images = imagesToSend.map(function (im) { return im.dataUrl; });
    }
    if (audioToSend) {
      _sessionAudioBlobs[audioToSend.tempId] = {
        blob: audioToSend.blob,
        objectUrl: audioToSend.objectUrl,
        fileName: audioToSend.fileName
      };
      userMsg.audioMeta = {
        clipId: audioToSend.tempId,
        name: audioToSend.fileName,
        durationSec: audioToSend.durationSec,
        sizeBytes: audioToSend.sizeBytes,
        presetLabel: presetLabel
      };
    }

    sess.messages.push(userMsg);
    var userMsgIndex = sess.messages.length - 1;
    sess.updatedAt = nowIso;
    persistSessions();

    renderChatMessages();
    if (_historyOpen) renderHistoryList();

    if (audioToSend) {
      var prefs = loadPrefs();
      var engineChoice = (document.getElementById('sai-staged-engine') && document.getElementById('sai-staged-engine').value) || prefs.audioEngine || 'auto';
      _executeAttempt({
        kind: 'audio',
        sessionId: sess.id,
        userMsgIndex: userMsgIndex,
        blob: audioToSend.blob,
        fileName: audioToSend.fileName,
        preset: preset,
        question: text,
        engine: engineChoice
      });
    } else {
      var contents = _buildConversationContents(sess.messages, imagesToSend);
      _executeAttempt({
        kind: 'text',
        sessionId: sess.id,
        contents: contents
      });
    }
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
    if (window.VienixAiModels && typeof window.VienixAiModels.closeModelPopover === 'function') {
      window.VienixAiModels.closeModelPopover();
    }
    abortActiveRequestSilently();
    _SaiRecorder.cancel();
    renderAudioStagingUI();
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
    bootstrapAudioOnce();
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
    getGroqKey: getStandaloneGroqKey,
    setGroqKey: setStandaloneGroqKey,
    getAudioEngine: function () { return loadPrefs().audioEngine || 'hybrid'; },
    sendMessage: sendMessage
  };

  window.openStandaloneAiModal = open;
  window.closeStandaloneAiModal = close;
  window.toggleStandaloneAiFeature = function (enabled) {
    setEnabled(!!enabled);
  };
})();
