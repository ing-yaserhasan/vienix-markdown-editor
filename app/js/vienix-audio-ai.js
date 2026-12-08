/**
 * ============================================================================
 * Vienix Audio AI Suite (Recording, Upload, Hybrid Transcription & Coaching)
 * Isolated modular engine — Zero impact on existing core & storage on idle.
 * ============================================================================
 */
(function () {
  'use strict';

  var VAULT_DB_NAME = 'vienix_audio_vault_db';
  var VAULT_DB_VERSION = 1;
  var VAULT_STORE_NAME = 'audio_clips';
  var AUDIO_SETTINGS_KEY = 'vienix_audio_ai_settings';
  var GEMINI_INLINE_MAX_BYTES = 14 * 1024 * 1024; // 14 MB raw (~18.7 MB Base64, under 20 MB cap)
  var GROQ_WHISPER_MAX_BYTES = 25 * 1024 * 1024;  // 25 MB Groq Free Tier limit
  var GEMINI_UPLOAD_URL = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
  var GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

  // --------------------------------------------------------------------------
  // 1. Lightweight Settings & Shared Helpers
  // --------------------------------------------------------------------------
  var DEFAULT_AUDIO_SETTINGS = {
    engineMode: 'auto',     // 'auto' | 'hybrid' | 'gemini' | 'groq'
    retainByDefault: false, // Privacy & storage-safe default: do not persist raw audio
    speechLang: 'de-AT'
  };

  function getAudioSettings() {
    try {
      var raw = (typeof window.getStagedSettingsStorage === 'function')
        ? window.getStagedSettingsStorage(AUDIO_SETTINGS_KEY)
        : localStorage.getItem(AUDIO_SETTINGS_KEY);
      if (raw) return Object.assign({}, DEFAULT_AUDIO_SETTINGS, JSON.parse(raw));
    } catch (_) {}
    return Object.assign({}, DEFAULT_AUDIO_SETTINGS);
  }

  function saveAudioSettings(patch) {
    var next = Object.assign(getAudioSettings(), patch || {});
    try {
      var str = JSON.stringify(next);
      if (typeof window.stageSettingsStorageWrite === 'function') {
        window.stageSettingsStorageWrite(AUDIO_SETTINGS_KEY, str);
      } else {
        localStorage.setItem(AUDIO_SETTINGS_KEY, str);
      }
    } catch (_) {}
    return next;
  }

  function formatBytes(bytes) {
    var b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatDuration(sec) {
    var s = Math.max(0, Math.round(Number(sec) || 0));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function notify(msg, type, duration) {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, type || 'info', duration || 2600);
    } else if (typeof console !== 'undefined') {
      console.log('[VienixAudioAI]', msg);
    }
  }

  function getGroqKey() {
    var el = document.getElementById('s-groq-key');
    if (el && el.value && el.value.trim()) return el.value.trim();
    if (window.vienixSettings && window.vienixSettings.groqKey) {
      return String(window.vienixSettings.groqKey).trim();
    }
    try {
      if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
        var cached = window.VienixIDB.getSync('vienix_settings');
        if (cached && cached.groqKey) return String(cached.groqKey).trim();
      }
      var raw = localStorage.getItem('vienix_settings');
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.groqKey) return String(parsed.groqKey).trim();
      }
    } catch (_) {}
    return '';
  }

  function getGeminiKeys() {
    if (typeof window.loadAiKeys === 'function') {
      return window.loadAiKeys() || [];
    }
    return [];
  }

  function getGoogleTtsKey() {
    var el = document.getElementById('s-google-tts-key');
    if (el && el.value && el.value.trim()) return el.value.trim();
    if (window.vienixSettings && window.vienixSettings.googleTtsKey) {
      return String(window.vienixSettings.googleTtsKey).trim();
    }
    return '';
  }

  function normalizeAudioMeta(blob, originalName) {
    var name = (originalName || '').trim() || ('recording_' + new Date().toISOString().slice(11, 19).replace(/:/g, '-') + '.webm');
    var extMatch = name.toLowerCase().match(/\.([a-z0-9]+)$/);
    var ext = extMatch ? extMatch[1] : '';
    var rawType = (blob && blob.type ? blob.type : '').toLowerCase().split(';')[0].trim();

    var extByMime = {
      'audio/webm': 'webm',
      'video/webm': 'webm',
      'audio/mp4': 'm4a',
      'video/mp4': 'm4a',
      'audio/x-m4a': 'm4a',
      'audio/m4a': 'm4a',
      'audio/aac': 'aac',
      'audio/mpeg': 'mp3',
      'audio/mp3': 'mp3',
      'audio/wav': 'wav',
      'audio/wave': 'wav',
      'audio/x-wav': 'wav',
      'audio/ogg': 'ogg',
      'application/ogg': 'ogg',
      'audio/opus': 'ogg',
      'audio/flac': 'flac',
      'audio/aiff': 'aiff'
    };

    var geminiMimeByExt = {
      'webm': 'audio/webm',
      'mp4': 'audio/mp4',
      'm4a': 'audio/mp4',
      'aac': 'audio/aac',
      'mp3': 'audio/mp3',
      'wav': 'audio/wav',
      'ogg': 'audio/ogg',
      'oga': 'audio/ogg',
      'flac': 'audio/flac',
      'aiff': 'audio/aiff'
    };

    var resolvedExt = ext || extByMime[rawType] || 'webm';
    var geminiMime = geminiMimeByExt[resolvedExt] || (rawType && rawType.startsWith('audio/') ? rawType : 'audio/webm');
    var uploadName = extMatch ? name : (name + '.' + resolvedExt);

    return {
      fileName: uploadName,
      ext: resolvedExt,
      geminiMime: geminiMime,
      groqMime: rawType || geminiMime
    };
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var res = String(reader.result || '');
        var idx = res.indexOf('base64,');
        resolve(idx !== -1 ? res.slice(idx + 7) : res);
      };
      reader.onerror = function () {
        reject(new Error('تعذر قراءة الملف الصوتي في المتصفح'));
      };
      reader.readAsDataURL(blob);
    });
  }

  function probeBlobDuration(blob, fallbackSec) {
    return new Promise(function (resolve) {
      if (!blob) return resolve(fallbackSec || 0);
      var url = null;
      try {
        url = URL.createObjectURL(blob);
        var audio = document.createElement('audio');
        var done = false;
        var finish = function (dur) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (url) try { URL.revokeObjectURL(url); } catch (_) {}
          audio.removeAttribute('src');
          resolve(isFinite(dur) && dur > 0 ? dur : (fallbackSec || 0));
        };
        var timer = setTimeout(function () { finish(fallbackSec || 0); }, 1500);
        audio.preload = 'metadata';
        audio.onloadedmetadata = function () {
          finish(audio.duration);
        };
        audio.onerror = function () { finish(fallbackSec || 0); };
        audio.src = url;
      } catch (_) {
        if (url) try { URL.revokeObjectURL(url); } catch (__) {}
        resolve(fallbackSec || 0);
      }
    });
  }

  // --------------------------------------------------------------------------
  // 2. Isolated IndexedDB Audio Vault (Zero impact on VienixIDB & memoryCache)
  // --------------------------------------------------------------------------
  var AudioVault = {
    _dbPromise: null,

    openDB: function () {
      if (this._dbPromise) return this._dbPromise;
      var self = this;
      this._dbPromise = new Promise(function (resolve, reject) {
        if (!window.indexedDB) {
          return reject(new Error('IndexedDB غير مدعوم في هذا المتصفح'));
        }
        var req = window.indexedDB.open(VAULT_DB_NAME, VAULT_DB_VERSION);
        req.onupgradeneeded = function (e) {
          var db = e.target.result;
          if (!db.objectStoreNames.contains(VAULT_STORE_NAME)) {
            db.createObjectStore(VAULT_STORE_NAME, { keyPath: 'id' });
          }
        };
        req.onsuccess = function (e) {
          resolve(e.target.result);
        };
        req.onerror = function (e) {
          self._dbPromise = null;
          reject(e.target.error || new Error('تعذر فتح خزنة الصوتيات'));
        };
      });
      return this._dbPromise;
    },

    saveClip: async function (blob, meta) {
      var db = await this.openDB();
      var id = 'vaud_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
      var mime = (meta && meta.mimeType) || (blob && blob.type) || 'audio/webm';
      var baseRecord = {
        id: id,
        name: (meta && meta.name) || 'تسجيل صوتي',
        mimeType: mime,
        sizeBytes: blob.size || 0,
        durationSec: (meta && meta.durationSec) || 0,
        createdAt: Date.now()
      };

      var writeRecord = function (record) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(VAULT_STORE_NAME, 'readwrite');
          tx.objectStore(VAULT_STORE_NAME).put(record);
          tx.oncomplete = function () { resolve(record); };
          tx.onerror = function (ev) { reject(ev.target.error || new Error('فشل الحفظ في خزنة الصوتيات')); };
        });
      };

      try {
        await writeRecord(Object.assign({}, baseRecord, { blob: blob }));
      } catch (err) {
        // iOS/WebKit fallback when Blob cloning into IDB fails
        var buf = await blob.arrayBuffer();
        await writeRecord(Object.assign({}, baseRecord, { buffer: buf }));
      }
      return baseRecord;
    },

    getClip: async function (id) {
      if (!id) return null;
      var db = await this.openDB();
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(VAULT_STORE_NAME, 'readonly');
        var req = tx.objectStore(VAULT_STORE_NAME).get(id);
        req.onsuccess = function () {
          var rec = req.result;
          if (!rec) return resolve(null);
          if (!rec.blob && rec.buffer) {
            rec.blob = new Blob([rec.buffer], { type: rec.mimeType || 'audio/webm' });
          }
          resolve(rec);
        };
        req.onerror = function (ev) { reject(ev.target.error); };
      });
    },

    listClips: async function () {
      var db = await this.openDB();
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(VAULT_STORE_NAME, 'readonly');
        var req = tx.objectStore(VAULT_STORE_NAME).getAll();
        req.onsuccess = function () {
          var list = (req.result || []).map(function (r) {
            return {
              id: r.id,
              name: r.name,
              mimeType: r.mimeType,
              sizeBytes: r.sizeBytes || (r.blob ? r.blob.size : 0),
              durationSec: r.durationSec || 0,
              createdAt: r.createdAt || 0
            };
          }).sort(function (a, b) { return b.createdAt - a.createdAt; });
          resolve(list);
        };
        req.onerror = function (ev) { reject(ev.target.error); };
      });
    },

    deleteClip: async function (id) {
      if (!id) return;
      var db = await this.openDB();
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(VAULT_STORE_NAME, 'readwrite');
        tx.objectStore(VAULT_STORE_NAME).delete(id);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function (ev) { reject(ev.target.error); };
      });
    },

    clearAll: async function () {
      var db = await this.openDB();
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(VAULT_STORE_NAME, 'readwrite');
        tx.objectStore(VAULT_STORE_NAME).clear();
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function (ev) { reject(ev.target.error); };
      });
    },

    getVaultStats: async function () {
      try {
        var items = await this.listClips();
        var bytes = items.reduce(function (sum, it) { return sum + (it.sizeBytes || 0); }, 0);
        return { count: items.length, totalBytes: bytes, items: items };
      } catch (_) {
        return { count: 0, totalBytes: 0, items: [] };
      }
    }
  };

  // --------------------------------------------------------------------------
  // 3. Cross-Browser MediaRecorder Engine (WebM/Opus + iOS MP4/AAC)
  // --------------------------------------------------------------------------
  var RecorderEngine = {
    activeOwner: null, // 'chat' | 'quick' | 'coach'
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
      if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
        return '';
      }
      var candidates = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4;codecs=mp4a.40.2',
        'audio/mp4',
        'audio/aac',
        'audio/ogg;codecs=opus',
        'audio/ogg'
      ];
      for (var i = 0; i < candidates.length; i++) {
        try {
          if (MediaRecorder.isTypeSupported(candidates[i])) return candidates[i];
        } catch (_) {}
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

    _cleanupResources: function () {
      if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = null; }
      if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = null; }
      if (this.mediaStream) {
        try {
          this.mediaStream.getTracks().forEach(function (t) { t.stop(); });
        } catch (_) {}
        this.mediaStream = null;
      }
      if (this.audioCtx) {
        try { this.audioCtx.close(); } catch (_) {}
        this.audioCtx = null;
        this.analyser = null;
      }
    },

    start: async function (owner, callbacks) {
      if (this.isRecording()) {
        throw new Error('يوجد تسجيل صوتي جارٍ حالياً في موضع آخر');
      }
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
        throw new Error('المتصفح الحالي لا يدعم تسجيل الصوت أو أن الصفحة لا تعمل عبر اتصال آمن HTTPS');
      }

      this.activeOwner = owner;
      this.callbacks = callbacks || {};
      this.chunks = [];
      this.accumulatedMs = 0;

      var stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
      } catch (permErr) {
        this.activeOwner = null;
        if (permErr && (permErr.name === 'NotAllowedError' || permErr.name === 'PermissionDeniedError')) {
          throw new Error('تم رفض إذن الميكروفون. اسمح للتطبيق بالوصول إلى الميكروفون من إعدادات المتصفح.');
        }
        if (permErr && permErr.name === 'NotFoundError') {
          throw new Error('لم يتم العثور على ميكروفون متصل بهذا الجهاز.');
        }
        throw new Error('تعذر تشغيل الميكروفون: ' + (permErr && permErr.message ? permErr.message : 'خطأ غير معروف'));
      }

      this.mediaStream = stream;
      var mime = this.getSupportedMimeType();
      this.selectedMime = mime;

      var recorder;
      try {
        recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (_) {
        recorder = new MediaRecorder(stream);
        this.selectedMime = recorder.mimeType || '';
      }

      var self = this;
      this.recorder = recorder;
      recorder.ondataavailable = function (ev) {
        if (ev.data && ev.data.size > 0) self.chunks.push(ev.data);
      };

      // Live volume analyser for smooth waveform UI
      try {
        var AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          this.audioCtx = new AudioCtx();
          var source = this.audioCtx.createMediaStreamSource(stream);
          var analyser = this.audioCtx.createAnalyser();
          analyser.fftSize = 64;
          source.connect(analyser);
          this.analyser = analyser;
          var dataArr = new Uint8Array(analyser.frequencyBinCount);
          var pump = function () {
            if (!self.analyser || !self.recorder || self.recorder.state === 'inactive') return;
            if (self.recorder.state === 'recording') {
              self.analyser.getByteFrequencyData(dataArr);
              var avg = 0;
              for (var i = 0; i < dataArr.length; i++) avg += dataArr[i];
              avg = avg / (dataArr.length || 1);
              if (self.callbacks.onLevel) self.callbacks.onLevel(Math.min(1, avg / 95), dataArr);
            } else if (self.callbacks.onLevel) {
              self.callbacks.onLevel(0.05, null);
            }
            self.rafId = requestAnimationFrame(pump);
          };
          this.rafId = requestAnimationFrame(pump);
        }
      } catch (_) {}

      this.startedAt = Date.now();
      recorder.start();

      this.tickTimer = setInterval(function () {
        if (self.callbacks && self.callbacks.onTick) {
          self.callbacks.onTick(self.getElapsedSec());
        }
      }, 300);

      if (this.callbacks.onTick) this.callbacks.onTick(0);
    },

    pause: function () {
      if (!this.recorder || this.recorder.state !== 'recording') return false;
      if (typeof this.recorder.pause !== 'function') return false;
      this.accumulatedMs += Date.now() - this.startedAt;
      this.recorder.pause();
      return true;
    },

    resume: function () {
      if (!this.recorder || this.recorder.state !== 'paused') return false;
      if (typeof this.recorder.resume !== 'function') return false;
      this.startedAt = Date.now();
      this.recorder.resume();
      return true;
    },

    stop: function () {
      var self = this;
      if (!this.recorder) return Promise.resolve(null);
      var rec = this.recorder;
      var owner = this.activeOwner;

      if (rec.state === 'recording') {
        this.accumulatedMs += Date.now() - this.startedAt;
      }
      var approxSec = Math.max(1, Math.round(this.accumulatedMs / 1000));

      return new Promise(function (resolve, reject) {
        rec.onstop = async function () {
          var finalMime = rec.mimeType || self.selectedMime || 'audio/webm';
          var chunks = self.chunks.slice();
          self.chunks = [];
          self.recorder = null;
          self.activeOwner = null;
          self._cleanupResources();

          var blob = new Blob(chunks, { type: finalMime });
          if (!blob.size) {
            return reject(new Error('التسجيل فارغ، تأكد من التقاط الصوت وحاول مجدداً'));
          }
          var norm = normalizeAudioMeta(blob, 'تسجيل_' + formatDuration(approxSec).replace(':', '-') + '.' + (finalMime.indexOf('mp4') !== -1 || finalMime.indexOf('aac') !== -1 ? 'm4a' : (finalMime.indexOf('ogg') !== -1 ? 'ogg' : 'webm')));
          var dur = await probeBlobDuration(blob, approxSec);
          resolve({
            owner: owner,
            blob: blob,
            mimeType: norm.geminiMime,
            groqMime: norm.groqMime,
            fileName: norm.fileName,
            sizeBytes: blob.size,
            durationSec: dur
          });
        };
        rec.onerror = function (ev) {
          self.chunks = [];
          self.recorder = null;
          self.activeOwner = null;
          self._cleanupResources();
          reject(new Error('تعذر إنهاء التسجيل الصوتي'));
        };
        try {
          if (rec.state !== 'inactive') rec.stop();
          else rec.onstop();
        } catch (err) {
          self._cleanupResources();
          reject(err);
        }
      });
    },

    cancel: function () {
      if (!this.recorder) {
        this._cleanupResources();
        this.activeOwner = null;
        return;
      }
      var rec = this.recorder;
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      try {
        if (rec.state !== 'inactive') rec.stop();
      } catch (_) {}
      this.chunks = [];
      this.recorder = null;
      this.activeOwner = null;
      this._cleanupResources();
    }
  };

  // --------------------------------------------------------------------------
  // 4. Prompt Templates (All 7 Ideas Covered)
  // --------------------------------------------------------------------------
  var PRESET_LABELS = {
    verbatim: 'تفريغ حرفي نظيف',
    structured: 'ملاحظة Markdown منظّمة',
    mermaid: 'ملخص + مخطط Mermaid',
    timestamps: 'فهرس وطوابع زمنية [mm:ss]',
    lang_card: 'بطاقة تعلّم لغة',
    free: 'تحليل وسؤال حر',
    pronunciation_coach: 'تقييم وتصحيح النطق'
  };

  function buildAudioPrompt(preset, opts) {
    opts = opts || {};
    var customQuestion = (opts.question || '').trim();
    var transcript = (opts.transcript || '').trim();
    var targetPhrase = (opts.targetPhrase || '').trim();
    var targetLang = (opts.targetLang || 'de-AT').trim();

    if (preset === 'pronunciation_coach') {
      return [
        'أنت مدرب نطق لغوي دقيق وصادق (Phonetics Coach).',
        'استمع بتركيز شديد لتسجيل صوت المستخدم الفعلي، ولا تخمّن أن النطق صحيح بمجرد تشابه الكلمة.',
        'الجملة المستهدفة (' + targetLang + '): «' + targetPhrase + '»',
        '',
        'قدّم التقييم بالعربية وفق هذا الهيكل المنظّم بماركداون:',
        '### 🎯 التقييم العام: [الدرجة من 10] / 10',
        '1. **ما سُمع فعلياً:** اذكر هل نُطقت الجملة كاملة وبوضوح أو إن وُجد بتر/استبدال كلمات.',
        '2. **نقاط القوة:** الأصوات والكلمات التي أتقنها المستخدم.',
        '3. **الأخطاء والتدقيق الصوتي:** حدد بدقة الكلمات أو الحروف التي تحتاج تعديلاً (مثل مخارج ch / r / ä / ö / ü أو طول المد أو موضع التشديد Stress).',
        '4. **تمرين تصحيح عملي:** نصيحة قصيرة واضحة لإعادة نطقها بشكل أقرب للأصل.'
      ].join('\n');
    }

    var instructionByPreset = {
      verbatim: [
        'المطلوب: تفريغ صوتي حرفي ودقيق للمحتوى.',
        '- حافظ على لغة كل جزء كما نُطق (سواء بالعربية أو الألمانية أو الإنجليزية أو مختلطاً).',
        '- أضف علامات الترقيم الصحيحة وقسّم الكلام لفقرات طبيعية مريحة للقراءة.',
        '- تجنّب أي مقدمات أو تعليقات مثل "إليك التفريغ:" واكتب النص المفرّغ مباشرةً بصيغة نظيفة.'
      ].join('\n'),

      structured: [
        'المطلوب: تحويل المحتوى الصوتي إلى ملاحظة Markdown احترافية ومنسّقة بالكامل:',
        '- ابدأ بعنوان `#` واضح ومعبّر عن الموضوع.',
        '- نظّم الأفكار تحت عناوين فرعية `##` ونقاط مرتبة.',
        '- أبرز المصطلحات والأسماء والأفكار الجوهرية بالخط العريض `**...**`.',
        '- إذا ذُكرت خطوات عمل أو واجبات أو تذكيرات، استخرجها في قسم منفصل كقائمة مهام `- [ ]`.',
        '- لا تكتب الملاحظة داخل كتلة كود.'
      ].join('\n'),

      mermaid: [
        'المطلوب: تحليل المحتوى الصوتي وإنتاج ملخص مرئي متكامل بصيغة Markdown:',
        '1. `#` عنوان الموضوع + ملخص تنفيذي مركّز في 3–5 نقاط.',
        '2. جدول Markdown للمصطلحات أو المفارقات أو الخطوات المهمة إن وُجدت.',
        '3. مخطط بصري تفاعلي في النهاية داخل كتلة كود ```mermaid (استخدم `mindmap` أو `flowchart TD`، وضع علامتي تنصيص `"..."` حول النصوص التي تحوي أقواساً أو رموزاً خاصة حتى يعمل المخطط بسلاسة).'
      ].join('\n'),

      timestamps: [
        'المطلوب: إنتاج فهرس وتفريغ منظّم بطوابع زمنية `[mm:ss]`:',
        '- اكتب أمام كل محور أو انتقالة في الحديث الطابع الزمني `[mm:ss]` بخط عريض متبوعاً بعنوان موجز وتفاصيل النقطة.',
        '- في النهاية أضف خلاصة سريعة لأهم الأرقام أو المواعيد أو الأسماء المذكورة.'
      ].join('\n'),

      lang_card: [
        'أنت معلم لغات محترف للمستخدم العربي. حوّل هذا المحتوى إلى **بطاقة تعلّم لغة متكاملة بماركداون**:',
        '1. اعرض الجمل أو الكلمات الأجنبية المستخلصة في **أسطر مستقلة نظيفة بلغة أصلية خالصة** (دون خلط كلمات عربية معها في نفس السطر حتى يتعرف عليها مساعد النطق الصوتي تلقائياً!).',
        '2. قدّم الترجمة العربية الدقيقة وشرحاً مركّزاً للاستخدام أو السياق.',
        '3. أضف ملاحظة نحوية أو جدولاً لتصريف الفعل / الحالة الإعرابية إن لزم.',
        '4. اختم بـ 3 جمل أمثلة عملية (كل جملة أجنبية في سطر مستقل وتحتها ترجمتها العربية).'
      ].join('\n'),

      free: customQuestion || 'استمع إلى المقطع الصوتي ولخّص أهم ما ورد فيه وأجب بوضوح ومباشرة.'
    };

    var coreTask = instructionByPreset[preset] || instructionByPreset.free;
    if (customQuestion && preset !== 'free') {
      coreTask += '\n\nملاحظة/طلب إضافي من المستخدم:\n' + customQuestion;
    }

    if (opts.hasImageContext) {
      coreTask += '\n\nملاحظة هامة: يوجد صورة مرفقة مع هذا الطلب الصوتي من المستند؛ اربط الإجابة بما يظهر في الصورة مع طلب المستخدم الصوتي.';
    }

    if (transcript) {
      return [
        'أنت مساعد ذكي خبير تدعم Markdown بالكامل وترد باللغة العربية بذكاء وإيجاز دقيق.',
        'فيما يلي نص صوتي مفرّغ بدقة (بما في ذلك الطوابع الزمنية إن توفرت):',
        '',
        '--- النص المفرّغ من الصوت ---',
        transcript,
        '--- نهاية النص المفرّغ ---',
        '',
        coreTask
      ].join('\n');
    }

    return [
      'أنت مساعد ذكي خبير تدعم Markdown بالكامل وترد باللغة العربية بدقة واحترافية.',
      'استمع إلى الملف الصوتي المرفق بعناية ونفّذ المطلوب التالي:',
      '',
      coreTask
    ].join('\n');
  }

  // --------------------------------------------------------------------------
  // 5. Dual AI Engine (Gemini Inline + Gemini Files API + Groq Whisper)
  // --------------------------------------------------------------------------
  async function uploadToGeminiFilesAPI(blob, mimeType, displayName, apiKey, signal, onProgress) {
    if (onProgress) onProgress('جاري رفع الملف الصوتي الكبير إلى Gemini (' + formatBytes(blob.size) + ')...');

    // Single-request multipart/related upload works cleanly over browser CORS without custom response header exposure
    var boundary = 'vienix_gemini_boundary_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    var metadataJson = JSON.stringify({ file: { display_name: displayName || 'vienix_audio' } });
    var headerPart =
      '--' + boundary + '\r\n' +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      metadataJson + '\r\n' +
      '--' + boundary + '\r\n' +
      'Content-Type: ' + (mimeType || 'audio/mp3') + '\r\n\r\n';
    var footerPart = '\r\n--' + boundary + '--';

    var multipartBody = new Blob([headerPart, blob, footerPart]);
    var upRes = await fetch(GEMINI_UPLOAD_URL + '?uploadType=multipart&key=' + encodeURIComponent(apiKey.trim()), {
      method: 'POST',
      signal: signal,
      headers: {
        'Content-Type': 'multipart/related; boundary=' + boundary
      },
      body: multipartBody
    });

    if (!upRes.ok) {
      throw new Error('فشل رفع الملف الصوتي لـ Gemini (' + upRes.status + ')');
    }

    var info = await upRes.json();
    var fileObj = info && info.file ? info.file : info;
    if (!fileObj || !fileObj.uri) {
      throw new Error('استجابة غير مكتملة بعد رفع الملف لـ Gemini');
    }

    // Poll if file is still PROCESSING
    var fileNameRemote = fileObj.name;
    var state = fileObj.state || 'ACTIVE';
    var attempts = 0;
    while (state === 'PROCESSING' && attempts < 20) {
      if (signal && signal.aborted) throw new Error('تم إلغاء الطلب');
      if (onProgress) onProgress('جاري معالجة الملف الصوتي في Gemini...');
      await new Promise(function (r) { setTimeout(r, 1000); });
      var chk = await fetch(GEMINI_API_BASE + '/' + fileNameRemote + '?key=' + encodeURIComponent(apiKey.trim()), { signal: signal });
      if (chk.ok) {
        var chkData = await chk.json();
        state = chkData.state || 'ACTIVE';
      } else {
        break;
      }
      attempts++;
    }

    if (state === 'FAILED') {
      throw new Error('تعذر معالجة صيغة الملف الصوتي داخل Gemini');
    }

    return { fileUri: fileObj.uri, fileNameRemote: fileNameRemote, apiKey: apiKey };
  }

  function deleteGeminiRemoteFile(fileNameRemote, apiKey) {
    if (!fileNameRemote || !apiKey) return;
    fetch(GEMINI_API_BASE + '/' + fileNameRemote + '?key=' + encodeURIComponent(apiKey.trim()), {
      method: 'DELETE'
    }).catch(function () {});
  }

  async function callGroqWhisper(blob, meta, groqKey, signal, onProgress) {
    if (!groqKey) {
      throw new Error('مفتاح Groq API غير مضبوط في الإعدادات ← تبويب API');
    }
    if (blob.size > GROQ_WHISPER_MAX_BYTES) {
      throw new Error('حجم الملف (' + formatBytes(blob.size) + ') يتجاوز حد Groq Whisper المجاني (25 MB). استخدم محرك Gemini للملفات الأكبر.');
    }

    var models = ['whisper-large-v3-turbo', 'whisper-large-v3'];
    var lastErr = null;

    for (var i = 0; i < models.length; i++) {
      var model = models[i];
      if (onProgress) onProgress('جاري التفريغ الصوتي عبر Groq (' + model + ')...');
      var fd = new FormData();
      fd.append('file', blob, meta.fileName);
      fd.append('model', model);
      fd.append('response_format', 'verbose_json');
      fd.append('timestamp_granularities[]', 'segment');

      var res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        signal: signal,
        headers: {
          'Authorization': 'Bearer ' + groqKey
        },
        body: fd
      });

      if (res.ok) {
        var data = await res.json();
        var plainText = (data && data.text ? String(data.text) : '').trim();
        var segments = Array.isArray(data && data.segments) ? data.segments : [];
        var timelineText = '';
        if (segments.length > 0) {
          timelineText = segments.map(function (seg) {
            return '**[' + formatDuration(seg.start) + ']** ' + String(seg.text || '').trim();
          }).join('\n\n');
        } else {
          timelineText = plainText;
        }
        return {
          model: model,
          text: plainText,
          timelineText: timelineText,
          duration: data && data.duration ? data.duration : 0,
          language: data && data.language ? data.language : ''
        };
      }

      var errBody = {};
      try { errBody = await res.json(); } catch (_) {}
      var errMsg = (errBody.error && errBody.error.message) || ('خطأ Groq ' + res.status);
      lastErr = new Error(errMsg);
      if (res.status === 401 || res.status === 403 || res.status === 413) {
        throw lastErr;
      }
    }

    throw lastErr || new Error('تعذر التفريغ الصوتي عبر Groq Whisper');
  }

  async function callGroqTextFallback(prompt, groqKey, signal, onProgress) {
    if (onProgress) onProgress('جاري تنسيق النص عبر Groq LLM...');
    if (window.VienixAiModels && typeof window.VienixAiModels.callGroqTextWithFallback === 'function') {
      return window.VienixAiModels.callGroqTextWithFallback({
        apiKey: groqKey,
        prompt: prompt,
        systemPrompt: 'أنت مساعد ذكي تدعم Markdown بالكامل وترد بالعربية بدقة واحترافية.',
        temperature: 0.4,
        maxTokens: 4096,
        signal: signal
      });
    }
    var res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      signal: signal,
      headers: {
        'Authorization': 'Bearer ' + groqKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.4,
        max_tokens: 4096,
        messages: [
          { role: 'system', content: 'أنت مساعد ذكي تدعم Markdown بالكامل وترد بالعربية بدقة واحترافية.' },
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

  async function callGeminiWithAudio(blob, meta, prompt, opts) {
    opts = opts || {};
    var keys = getGeminiKeys();
    if (!keys.length) {
      throw new Error('يرجى إضافة مفتاح Gemini API من الإعدادات ← الذكاء الاصطناعي');
    }
    if (typeof window.callGeminiAPI !== 'function') {
      throw new Error('محرك callGeminiAPI غير متاح');
    }

    // Use inline_data under 14 MB; otherwise Gemini Files API resumable upload + auto-delete
    if (blob.size <= GEMINI_INLINE_MAX_BYTES) {
      if (opts.onProgress) opts.onProgress('جاري إرسال الصوت إلى Gemini للمعالجة...');
      var b64 = await blobToBase64(blob);
      return await window.callGeminiAPI(prompt, {
        signal: opts.signal,
        temperature: opts.temperature || 0.4,
        maxTokens: opts.maxTokens || 8192,
        imageParts: opts.imageParts || undefined,
        audioParts: [{ mimeType: meta.geminiMime, base64: b64 }]
      });
    }

    // Large file > 14 MB: upload with active Gemini key and pin that key during generation
    var activeIdx = (typeof window.getAiKeyIndex === 'function' ? window.getAiKeyIndex() : 0) % keys.length;
    var lastErr = null;

    for (var attempt = 0; attempt < keys.length; attempt++) {
      var ki = (activeIdx + attempt) % keys.length;
      var apiKey = keys[ki];
      var uploaded = null;
      try {
        uploaded = await uploadToGeminiFilesAPI(blob, meta.geminiMime, meta.fileName, apiKey, opts.signal, opts.onProgress);
        if (opts.onProgress) opts.onProgress('جاري تحليل الملف الصوتي الكبير عبر Gemini...');
        var reply = await window.callGeminiAPI(prompt, {
          signal: opts.signal,
          pinnedApiKey: apiKey,
          temperature: opts.temperature || 0.4,
          maxTokens: opts.maxTokens || 8192,
          imageParts: opts.imageParts || undefined,
          audioParts: [{ mimeType: meta.geminiMime, fileUri: uploaded.fileUri }]
        });
        return reply;
      } catch (err) {
        if (err && err.message === 'تم إلغاء الطلب') throw err;
        lastErr = err;
      } finally {
        if (uploaded && uploaded.fileNameRemote) {
          deleteGeminiRemoteFile(uploaded.fileNameRemote, apiKey);
        }
      }
    }

    throw lastErr || new Error('تعذر تحليل الملف عبر Gemini Files API');
  }

  /**
   * Unified intelligent audio pipeline supporting:
   *  - auto | hybrid | gemini | groq
   */
  async function analyzeAudio(params) {
    params = params || {};
    var blob = params.blob;
    if (!blob) throw new Error('لا يوجد مقطع صوتي للتحليل');

    var preset = params.preset || 'structured';
    var question = params.question || '';
    var engineChoice = params.engine || getAudioSettings().engineMode || 'auto';
    var signal = params.signal;
    var onProgress = params.onProgress;

    var meta = normalizeAudioMeta(blob, params.fileName);
    var geminiKeys = getGeminiKeys();
    var groqKey = getGroqKey();

    // Pronunciation coach MUST hear the real audio directly via Gemini
    if (preset === 'pronunciation_coach') {
      var coachPrompt = buildAudioPrompt('pronunciation_coach', {
        targetPhrase: params.targetPhrase,
        targetLang: params.targetLang
      });
      var coachText = await callGeminiWithAudio(blob, meta, coachPrompt, {
        signal: signal,
        onProgress: onProgress,
        temperature: 0.35,
        maxTokens: 2048
      });
      return { text: coachText, engineUsed: 'Gemini Direct (Audio)', transcript: '' };
    }

    // Resolve concrete execution strategy
    var resolved = engineChoice;
    if (resolved === 'auto') {
      if (groqKey && geminiKeys.length) {
        if (preset === 'verbatim' || preset === 'timestamps' || blob.size > 6 * 1024 * 1024) {
          resolved = blob.size <= GROQ_WHISPER_MAX_BYTES ? 'hybrid' : 'gemini';
        } else {
          resolved = 'gemini';
        }
      } else if (geminiKeys.length) {
        resolved = 'gemini';
      } else if (groqKey) {
        resolved = 'groq';
      } else {
        throw new Error('أضف مفتاح Gemini API أو Groq API من الإعدادات للبدء بالتحليل الصوتي.');
      }
    }

    if (resolved === 'groq') {
      if (!groqKey) throw new Error('لم يتم العثور على مفتاح Groq API في الإعدادات.');
      var whisperRes = await callGroqWhisper(blob, meta, groqKey, signal, onProgress);
      if (preset === 'verbatim') {
        return { text: whisperRes.text, engineUsed: 'Groq Whisper', transcript: whisperRes.timelineText || whisperRes.text };
      }
      if (preset === 'timestamps') {
        return { text: whisperRes.timelineText || whisperRes.text, engineUsed: 'Groq Whisper [mm:ss]', transcript: whisperRes.timelineText || whisperRes.text };
      }
      var postPrompt = buildAudioPrompt(preset, { question: question, transcript: whisperRes.timelineText || whisperRes.text, hasImageContext: !!(params.imageParts && params.imageParts.length) });
      if (geminiKeys.length) {
        if (onProgress) onProgress('جاري التنسيق الذكي عبر Gemini...');
        var formatted = await window.callGeminiAPI(postPrompt, { signal: signal, maxTokens: 8192, imageParts: params.imageParts || undefined });
        return { text: formatted, engineUsed: 'Groq + Gemini', transcript: whisperRes.timelineText || whisperRes.text };
      }
      var groqFormatted = await callGroqTextFallback(postPrompt, groqKey, signal, onProgress);
      return { text: groqFormatted, engineUsed: 'Groq Whisper + LLM', transcript: whisperRes.timelineText || whisperRes.text };
    }

    if (resolved === 'hybrid') {
      if (!groqKey) {
        // Graceful fallback to Gemini if Groq key absent
        var gemOnlyPrompt = buildAudioPrompt(preset, { question: question, hasImageContext: !!(params.imageParts && params.imageParts.length) });
        var gemOnlyReply = await callGeminiWithAudio(blob, meta, gemOnlyPrompt, { signal: signal, onProgress: onProgress, imageParts: params.imageParts });
        return { text: gemOnlyReply, engineUsed: 'Gemini Audio', transcript: '' };
      }
      var wRes = await callGroqWhisper(blob, meta, groqKey, signal, onProgress);
      var richTranscript = wRes.timelineText || wRes.text;
      if (preset === 'verbatim' && !question) {
        return { text: wRes.text, engineUsed: 'Groq Whisper', transcript: richTranscript };
      }
      if (preset === 'timestamps' && !question) {
        return { text: richTranscript, engineUsed: 'Groq Whisper [mm:ss]', transcript: richTranscript };
      }
      var hybridPrompt = buildAudioPrompt(preset, { question: question, transcript: richTranscript, hasImageContext: !!(params.imageParts && params.imageParts.length) });
      if (geminiKeys.length) {
        if (onProgress) onProgress('تم التفريغ ✓ جاري المعالجة والتنسيق عبر Gemini...');
        var hybridReply = await window.callGeminiAPI(hybridPrompt, { signal: signal, maxTokens: 8192, imageParts: params.imageParts || undefined });
        return { text: hybridReply, engineUsed: 'هجين (Groq + Gemini)', transcript: richTranscript };
      }
      var hybridFallback = await callGroqTextFallback(hybridPrompt, groqKey, signal, onProgress);
      return { text: hybridFallback, engineUsed: 'Groq Whisper + LLM', transcript: richTranscript };
    }

    // Default: Gemini Direct Multimodal Audio
    var directPrompt = buildAudioPrompt(preset, { question: question, hasImageContext: !!(params.imageParts && params.imageParts.length) });
    var directReply = await callGeminiWithAudio(blob, meta, directPrompt, { signal: signal, onProgress: onProgress, imageParts: params.imageParts });
    return { text: directReply, engineUsed: blob.size > GEMINI_INLINE_MAX_BYTES ? 'Gemini Files API' : 'Gemini Direct Audio', transcript: '' };
  }

  // --------------------------------------------------------------------------
  // 6. Editor Insertion & Audio Marker Helpers
  // --------------------------------------------------------------------------
  function insertTextToEditor(text) {
    if (!text) return;
    if (typeof window.insertFormat === 'function') {
      var editor = (typeof window.isClassicMode !== 'undefined' && window.isClassicMode)
        ? document.getElementById('classic-markdown-input')
        : document.getElementById('markdown-input');
      var needsNewline = editor && editor.value && editor.selectionStart > 0 && editor.value[editor.selectionStart - 1] !== '\n';
      window.insertFormat('', '', (needsNewline ? '\n\n' : '') + text);
      return;
    }
    var fallbackEl = document.getElementById('markdown-input');
    if (!fallbackEl) return;
    var pos = fallbackEl.selectionStart || fallbackEl.value.length;
    fallbackEl.setRangeText(text, pos, fallbackEl.selectionEnd || pos, 'end');
    fallbackEl.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function buildAudioMarkerComment(vaultRecord) {
    if (!vaultRecord || !vaultRecord.id) return '';
    var safeTitle = String(vaultRecord.name || 'تسجيل صوتي').replace(/[|<>]/g, ' ').trim();
    var dur = formatDuration(vaultRecord.durationSec || 0);
    return '\n<!-- vienix-audio:' + vaultRecord.id + '|' + safeTitle + '|' + dur + ' -->\n';
  }

  // Hydrate <!-- vienix-audio:id|title|dur --> inside Preview cleanly (lazy load)
  function hydrateSavedAudioMarkers(container) {
    if (!container) return;
    var walker = document.createTreeWalker(container, NodeFilter.SHOW_COMMENT, null);
    var matches = [];
    var node;
    while ((node = walker.nextNode())) {
      if (node.parentElement && node.parentElement.closest('pre, code')) continue;
      var val = (node.nodeValue || '').trim();
      var m = val.match(/^vienix-audio:([a-zA-Z0-9_-]+)\|([^|]*)\|([0-9:]+)$/);
      if (m) matches.push({ node: node, id: m[1], title: m[2] || 'تسجيل صوتي', dur: m[3] || '00:00' });
    }

    matches.forEach(function (item) {
      var card = document.createElement('div');
      card.className = 'vai-saved-audio-card';
      card.setAttribute('contenteditable', 'false');
      card.setAttribute('data-vienix-audio-marker', item.id + '|' + item.title + '|' + item.dur);

      card.innerHTML =
        '<div class="vai-saved-audio-head">' +
          '<span class="vai-saved-audio-title">🎙️ ' + escapeHtml(item.title) + ' <small style="opacity:.7">(' + escapeHtml(item.dur) + ')</small></span>' +
          '<div class="vai-saved-audio-actions">' +
            '<button type="button" class="vai-mini-pill-btn vai-saved-play-btn">▶ تشغيل من الخزنة</button>' +
            '<button type="button" class="vai-remove-btn vai-saved-del-btn" title="حذف الصوت من الخزنة فقط (يبقى النص)">✕</button>' +
          '</div>' +
        '</div>' +
        '<div class="vai-saved-player-slot" style="display:none;"></div>';

      var playBtn = card.querySelector('.vai-saved-play-btn');
      var delBtn = card.querySelector('.vai-saved-del-btn');
      var playerSlot = card.querySelector('.vai-saved-player-slot');

      if (playBtn) {
        playBtn.addEventListener('click', async function (e) {
          e.stopPropagation();
          e.preventDefault();
          try {
            var clip = await AudioVault.getClip(item.id);
            if (!clip || !clip.blob) {
              notify('الملف الصوتي غير موجود في الخزنة (ربما تم حذفه لتوفير المساحة).', 'warning');
              return;
            }
            var objUrl = URL.createObjectURL(clip.blob);
            playerSlot.innerHTML = '<audio class="vai-audio-player" controls autoplay></audio>';
            var audioEl = playerSlot.querySelector('audio');
            audioEl.src = objUrl;
            playerSlot.style.display = 'block';
            playBtn.style.display = 'none';
          } catch (err) {
            notify('تعذر تشغيل الصوت: ' + err.message, 'error');
          }
        });
      }

      if (delBtn) {
        delBtn.addEventListener('click', async function (e) {
          e.stopPropagation();
          e.preventDefault();
          await AudioVault.deleteClip(item.id);
          refreshVaultUI();
          notify('تم حذف الصوت من الخزنة وبقي النص سليماً ✓', 'success');
          if (playerSlot) {
            playerSlot.innerHTML = '<small style="color:var(--text-muted)">تم حذف الصوت الخام من الخزنة لتوفير المساحة.</small>';
            playerSlot.style.display = 'block';
          }
          if (playBtn) playBtn.style.display = 'none';
        });
      }

      if (item.node.parentNode) {
        item.node.parentNode.replaceChild(card, item.node);
      }
    });
  }

  // --------------------------------------------------------------------------
  // 7. Ask AI Modal Integration (Upload + Record + Staging + Follow-up Q&A)
  // --------------------------------------------------------------------------
  var _sessionAudioCache = Object.create(null); // { clipId: { blob, mimeType, fileName, durationSec, sizeBytes, objectUrl, transcript, vaultId } }
  var _stagedChatAudio = null;                 // Pending audio waiting to be sent
  var _activeChatAudioContextId = null;        // Clip ID attached to current chat follow-ups
  var _selectedChatPreset = 'structured';
  var _chatVaultSaveChecked = false;
  var _abortController = null;
  var _audioChatReqSeq = 0;
  var _lastAudioAttempt = null;                // { clipId, isFirstUpload, preset, userPrompt, wantSaveVault, engineMode }

  function clearStagedChatAudio() {
    if (_stagedChatAudio && _stagedChatAudio.objectUrl && !_sessionAudioCache[_stagedChatAudio.tempId]) {
      try { URL.revokeObjectURL(_stagedChatAudio.objectUrl); } catch (_) {}
    }
    _stagedChatAudio = null;
    renderChatStagingUI();
  }

  function clearSessionAudioContext(revokeAll) {
    _activeChatAudioContextId = null;
    clearStagedChatAudio();
    if (revokeAll) {
      Object.keys(_sessionAudioCache).forEach(function (k) {
        if (_sessionAudioCache[k] && _sessionAudioCache[k].objectUrl) {
          try { URL.revokeObjectURL(_sessionAudioCache[k].objectUrl); } catch (_) {}
        }
        delete _sessionAudioCache[k];
      });
    }
    updateSessionCtxBar();
  }

  function updateSessionCtxBar() {
    var bar = document.getElementById('vai-session-ctx-bar');
    if (!bar) return;
    var ctx = _activeChatAudioContextId ? _sessionAudioCache[_activeChatAudioContextId] : null;
    if (!ctx) {
      bar.classList.remove('is-visible');
      bar.innerHTML = '';
      return;
    }
    bar.innerHTML =
      '<span class="vai-session-ctx-text">🎧 سياق الصوت نشط: <bdi dir="ltr"><strong>' + escapeHtml(ctx.fileName) + '</strong></bdi> <span dir="ltr">(' + formatDuration(ctx.durationSec) + ')</span></span>' +
      '<button type="button" class="vai-mini-pill-btn" onclick="VienixAudioAI.detachSessionAudio()">إزالة السياق</button>';
    bar.classList.add('is-visible');
  }

  function ensureAskAiModalDOM() {
    var inputBar = document.querySelector('#ai-chat-overlay .ai-chat-input-bar');
    if (!inputBar) return;

    if (!document.getElementById('vai-chat-staging')) {
      var staging = document.createElement('div');
      staging.id = 'vai-chat-staging';
      staging.className = 'vai-chat-staging';
      inputBar.parentNode.insertBefore(staging, inputBar);
    }

    if (!document.getElementById('vai-session-ctx-bar')) {
      var ctxBar = document.createElement('div');
      ctxBar.id = 'vai-session-ctx-bar';
      ctxBar.className = 'vai-session-ctx-bar';
      var stagingEl = document.getElementById('vai-chat-staging');
      inputBar.parentNode.insertBefore(ctxBar, stagingEl || inputBar);
    }

    if (!document.getElementById('vai-chat-tools')) {
      var fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.id = 'vai-chat-audio-file-input';
      fileInput.accept = 'audio/*,.mp3,.wav,.m4a,.ogg,.webm,.aac,.flac';
      fileInput.style.display = 'none';
      fileInput.addEventListener('change', handleChatFilePicked);

      var tools = document.createElement('div');
      tools.id = 'vai-chat-tools';
      tools.className = 'vai-chat-tools';
      tools.innerHTML =
        '<button type="button" class="vai-icon-btn" id="vai-btn-chat-upload" title="رفع ملف صوتي للتحليل والتفريغ (MP3, WAV, M4A, WebM...)">' +
          '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle>' +
          '</svg>' +
        '</button>' +
        '<button type="button" class="vai-icon-btn" id="vai-btn-chat-mic" title="تسجيل صوتي مباشر من الميكروفون">' +
          '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"></path>' +
            '<path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>' +
            '<line x1="12" y1="19" x2="12" y2="22"></line>' +
          '</svg>' +
        '</button>';

      tools.appendChild(fileInput);
      var textInp = document.getElementById('ai-chat-input');
      inputBar.insertBefore(tools, textInp);

      document.getElementById('vai-btn-chat-upload').addEventListener('click', function () {
        fileInput.value = '';
        fileInput.click();
      });
      document.getElementById('vai-btn-chat-mic').addEventListener('click', toggleChatRecording);
    }
  }

  async function handleChatFilePicked(e) {
    var file = e.target && e.target.files && e.target.files[0];
    if (!file) return;
    if (RecorderEngine.isRecording()) {
      notify('أوقف التسجيل الجاري أولاً قبل اختيار ملف.', 'warning');
      return;
    }
    var norm = normalizeAudioMeta(file, file.name);
    var dur = await probeBlobDuration(file, 0);
    stageChatAudio({
      blob: file,
      mimeType: norm.geminiMime,
      fileName: norm.fileName,
      sizeBytes: file.size,
      durationSec: dur
    });
  }

  function stageChatAudio(item) {
    clearStagedChatAudio();
    var tempId = 'aud_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    var objUrl = URL.createObjectURL(item.blob);
    _stagedChatAudio = {
      tempId: tempId,
      blob: item.blob,
      mimeType: item.mimeType,
      fileName: item.fileName,
      sizeBytes: item.sizeBytes,
      durationSec: item.durationSec,
      objectUrl: objUrl
    };
    renderChatStagingUI();
    var inp = document.getElementById('ai-chat-input');
    if (inp) inp.placeholder = 'اكتب سؤالك عن المقطع الصوتي أو اضغط "تحليل الآن"...';
  }

  async function toggleChatRecording() {
    var micBtn = document.getElementById('vai-btn-chat-mic');
    if (RecorderEngine.isRecording() && RecorderEngine.activeOwner === 'chat') {
      try {
        var rec = await RecorderEngine.stop();
        if (micBtn) micBtn.classList.remove('is-recording');
        if (rec) stageChatAudio(rec);
      } catch (err) {
        if (micBtn) micBtn.classList.remove('is-recording');
        notify(err.message, 'error');
        renderChatStagingUI();
      }
      return;
    }

    try {
      await RecorderEngine.start('chat', {
        onTick: function (sec) {
          var tEl = document.getElementById('vai-chat-rec-timer');
          if (tEl) tEl.textContent = formatDuration(sec);
        },
        onLevel: function (level, bins) {
          var bars = document.querySelectorAll('#vai-chat-waveform .vai-wave-bar');
          bars.forEach(function (bar, i) {
            var v = bins && bins.length ? (bins[i % bins.length] / 255) : level;
            var h = Math.max(4, Math.min(24, Math.round(4 + v * 20)));
            bar.style.height = h + 'px';
          });
        }
      });
      if (micBtn) micBtn.classList.add('is-recording');
      renderChatStagingUI();
    } catch (err) {
      if (micBtn) micBtn.classList.remove('is-recording');
      notify(err.message, 'error', 3500);
    }
  }

  function renderChatStagingUI() {
    var staging = document.getElementById('vai-chat-staging');
    var micBtn = document.getElementById('vai-btn-chat-mic');
    if (!staging) return;

    var isChatRec = RecorderEngine.isRecording() && RecorderEngine.activeOwner === 'chat';
    if (micBtn) {
      micBtn.classList.toggle('is-recording', isChatRec);
      micBtn.classList.toggle('has-audio', !!_stagedChatAudio && !isChatRec);
    }

    if (isChatRec) {
      var barsHtml = '';
      for (var i = 0; i < 16; i++) barsHtml += '<span class="vai-wave-bar"></span>';
      staging.innerHTML =
        '<div class="vai-record-banner">' +
          '<span class="vai-rec-dot ' + (RecorderEngine.isPaused() ? 'is-paused' : '') + '" id="vai-chat-rec-dot"></span>' +
          '<span class="vai-rec-timer" id="vai-chat-rec-timer">' + formatDuration(RecorderEngine.getElapsedSec()) + '</span>' +
          '<div class="vai-waveform" id="vai-chat-waveform">' + barsHtml + '</div>' +
          '<div class="vai-rec-controls">' +
            '<button type="button" class="vai-mini-pill-btn" id="vai-chat-rec-pause">' + (RecorderEngine.isPaused() ? '▶ استئناف' : '⏸ مؤقت') + '</button>' +
            '<button type="button" class="vai-mini-pill-btn is-danger" id="vai-chat-rec-stop">⏹ إنهاء وتجهيز</button>' +
            '<button type="button" class="vai-remove-btn" id="vai-chat-rec-cancel" title="إلغاء التسجيل">✕</button>' +
          '</div>' +
        '</div>';
      staging.classList.add('is-visible');

      document.getElementById('vai-chat-rec-pause').onclick = function () {
        if (RecorderEngine.isPaused()) RecorderEngine.resume();
        else RecorderEngine.pause();
        renderChatStagingUI();
      };
      document.getElementById('vai-chat-rec-stop').onclick = toggleChatRecording;
      document.getElementById('vai-chat-rec-cancel').onclick = function () {
        RecorderEngine.cancel();
        renderChatStagingUI();
      };
      return;
    }

    if (!_stagedChatAudio) {
      staging.classList.remove('is-visible');
      staging.innerHTML = '';
      return;
    }

    var settings = getAudioSettings();
    var presetBtns = [
      { id: 'structured', label: '✨ ملاحظة منظّمة' },
      { id: 'verbatim', label: '📝 تفريغ حرفي' },
      { id: 'mermaid', label: '🧠 ملخص + Mermaid' },
      { id: 'timestamps', label: '⏱️ فهرس [mm:ss]' },
      { id: 'lang_card', label: '🌍 بطاقة لغة' },
      { id: 'free', label: '💬 سؤال حر' }
    ].map(function (p) {
      return '<button type="button" class="vai-preset-chip ' + (_selectedChatPreset === p.id ? 'is-active' : '') + '" data-preset="' + p.id + '">' + p.label + '</button>';
    }).join('');

    staging.innerHTML =
      '<div class="vai-staged-card">' +
        '<div class="vai-staged-top">' +
          '<div class="vai-staged-meta">' +
            '<span class="vai-staged-badge">🎙️</span>' +
            '<div class="vai-staged-info">' +
              '<span class="vai-staged-name">' + escapeHtml(_stagedChatAudio.fileName) + '</span>' +
              '<span class="vai-staged-sub">' + formatDuration(_stagedChatAudio.durationSec) + ' • ' + formatBytes(_stagedChatAudio.sizeBytes) + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="vai-staged-actions-top">' +
            '<select class="vai-engine-select" id="vai-chat-engine-select" title="اختيار محرك التحليل">' +
              '<option value="auto" ' + (settings.engineMode === 'auto' ? 'selected' : '') + '>تلقائي ذكي</option>' +
              '<option value="hybrid" ' + (settings.engineMode === 'hybrid' ? 'selected' : '') + '>هجين (Groq+Gemini)</option>' +
              '<option value="gemini" ' + (settings.engineMode === 'gemini' ? 'selected' : '') + '>Gemini مباشر</option>' +
              '<option value="groq" ' + (settings.engineMode === 'groq' ? 'selected' : '') + '>Groq Whisper</option>' +
            '</select>' +
            '<button type="button" class="vai-remove-btn" id="vai-chat-clear-staged" title="إزالة المقطع الصوتي">✕</button>' +
          '</div>' +
        '</div>' +
        '<audio class="vai-audio-player" controls src="' + _stagedChatAudio.objectUrl + '"></audio>' +
        '<div class="vai-preset-row">' + presetBtns + '</div>' +
        '<div class="vai-vault-opt-row">' +
          '<label class="vai-checkbox-label">' +
            '<input type="checkbox" id="vai-chat-vault-save" ' + ((_chatVaultSaveChecked || settings.retainByDefault) ? 'checked' : '') + '>' +
            '<span>حفظ الصوت في الخزنة المعزولة (اختياري)</span>' +
          '</label>' +
          '<button type="button" class="vai-quick-go-btn" id="vai-chat-analyze-now">⚡ تحليل الآن</button>' +
        '</div>' +
      '</div>';

    staging.classList.add('is-visible');

    staging.querySelectorAll('.vai-preset-chip').forEach(function (btn) {
      btn.addEventListener('click', function () {
        _selectedChatPreset = btn.getAttribute('data-preset');
        renderChatStagingUI();
      });
    });

    document.getElementById('vai-chat-engine-select').addEventListener('change', function () {
      saveAudioSettings({ engineMode: this.value });
      syncAudioSettingsUI();
    });

    document.getElementById('vai-chat-vault-save').addEventListener('change', function () {
      _chatVaultSaveChecked = !!this.checked;
    });

    document.getElementById('vai-chat-clear-staged').addEventListener('click', clearStagedChatAudio);
    document.getElementById('vai-chat-analyze-now').addEventListener('click', function () {
      if (typeof window.sendAiMessage === 'function') window.sendAiMessage();
    });
  }

  function _executeAudioChatAttempt(attempt, apiBridge) {
    if (!attempt || !apiBridge) return;
    _lastAudioAttempt = attempt;
    var mySeq = ++_audioChatReqSeq;

    if (_abortController) {
      try { _abortController.abort(); } catch (_) {}
    }
    _abortController = new AbortController();
    apiBridge.setLoading(true);

    var msgs = apiBridge.getMessages();

    (async function () {
      try {
        var sessionRec = _sessionAudioCache[attempt.clipId];
        if (!sessionRec) {
          throw new Error('انتهت صلاحية الجلسة الصوتية المؤقتة — أرفق المقطع مجدداً');
        }
        var result;

        // Reuse cached transcript on follow-ups unless direct Gemini audio inspection is explicitly selected
        if (!attempt.isFirstUpload && sessionRec.transcript && attempt.engineMode !== 'gemini') {
          var followPrompt = buildAudioPrompt('free', {
            question: attempt.userPrompt,
            transcript: sessionRec.transcript,
            hasImageContext: !!(attempt.imageParts && attempt.imageParts.length)
          });
          var lbl = document.getElementById('ai-typing-label');
          if (lbl) lbl.textContent = 'جاري صياغة الإجابة من سياق الصوت...';
          var fReply = await window.callGeminiAPI(followPrompt, {
            signal: _abortController.signal,
            maxTokens: 8192,
            imageParts: attempt.imageParts || undefined
          });
          result = { text: fReply, engineUsed: 'سياق الصوت النشط', transcript: sessionRec.transcript };
        } else {
          result = await analyzeAudio({
            blob: sessionRec.blob,
            fileName: sessionRec.fileName,
            preset: attempt.preset,
            question: attempt.userPrompt,
            engine: attempt.engineMode,
            imageParts: attempt.imageParts || undefined,
            signal: _abortController.signal,
            onProgress: function (statusMsg) {
              var lbl = document.getElementById('ai-typing-label');
              if (lbl) lbl.textContent = statusMsg;
            }
          });
          if (result.transcript && !sessionRec.transcript) {
            sessionRec.transcript = result.transcript;
          } else if (!sessionRec.transcript && result.text && (attempt.preset === 'verbatim' || attempt.preset === 'timestamps')) {
            sessionRec.transcript = result.text;
          }
        }

        if (mySeq !== _audioChatReqSeq) return;

        // Save in isolated vault ONLY if explicitly opted-in
        var markerSuffix = '';
        if (attempt.wantSaveVault && !sessionRec.vaultId) {
          try {
            var vRec = await AudioVault.saveClip(sessionRec.blob, {
              name: sessionRec.fileName,
              mimeType: sessionRec.mimeType,
              durationSec: sessionRec.durationSec
            });
            sessionRec.vaultId = vRec.id;
            if (attempt.audioMeta) attempt.audioMeta.vaultId = vRec.id;
            markerSuffix = buildAudioMarkerComment(vRec);
            refreshVaultUI();
          } catch (vErr) {
            notify('تم التحليل، لكن تعذر الحفظ في الخزنة: ' + vErr.message, 'warning');
          }
        }

        if (mySeq !== _audioChatReqSeq) return;

        var finalReply = result.text + markerSuffix;
        msgs.push({
          role: 'model',
          content: finalReply,
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' • ' + result.engineUsed
        });
        apiBridge.saveHistory(msgs);
        apiBridge.setLoading(false);
        apiBridge.renderChat();
      } catch (err) {
        if (mySeq !== _audioChatReqSeq) return;
        if (err && (err.name === 'AbortError' || err.message === 'تم إلغاء الطلب')) return;
        msgs.push({
          role: 'model',
          content: '⚠️ ' + (err && err.message ? err.message : 'تعذر تحليل الصوت'),
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          isError: true
        });
        apiBridge.setLoading(false);
        apiBridge.renderChat();
      }
    })();
  }

  /**
   * Called by index.html bridge when user submits inside Ask AI modal.
   * Returns true if audio context handled this submission cleanly, false to let default text flow run.
   */
  function handleAskAiSubmit(textInputEl, apiBridge) {
    var staged = _stagedChatAudio;
    var followUpCtx = (!staged && _activeChatAudioContextId) ? _sessionAudioCache[_activeChatAudioContextId] : null;
    if (!staged && !followUpCtx) return false;

    var userPrompt = (textInputEl ? textInputEl.value : '').trim();
    if (!userPrompt && !staged) return false;

    if (textInputEl) textInputEl.value = '';
    var preset = staged ? _selectedChatPreset : 'free';
    var presetLabel = PRESET_LABELS[preset] || 'تحليل صوتي';
    var displayMsg = userPrompt || ('🎙️ تنفيذ: ' + presetLabel);

    var targetClip = staged || followUpCtx;
    var clipId = staged ? staged.tempId : _activeChatAudioContextId;

    var wantSaveVault = !!(staged && (document.getElementById('vai-chat-vault-save') ? document.getElementById('vai-chat-vault-save').checked : getAudioSettings().retainByDefault));

    // Move staged clip into lightweight in-memory session cache (no base64 in localStorage!)
    if (staged) {
      _sessionAudioCache[clipId] = {
        blob: staged.blob,
        mimeType: staged.mimeType,
        fileName: staged.fileName,
        sizeBytes: staged.sizeBytes,
        durationSec: staged.durationSec,
        objectUrl: staged.objectUrl,
        transcript: '',
        vaultId: null
      };
      _activeChatAudioContextId = clipId;
      _stagedChatAudio = null;
      renderChatStagingUI();
      updateSessionCtxBar();
    }

    var audioMeta = {
      clipId: clipId,
      name: targetClip.fileName,
      durationSec: targetClip.durationSec,
      sizeBytes: targetClip.sizeBytes,
      mimeType: targetClip.mimeType,
      presetLabel: presetLabel,
      vaultId: (_sessionAudioCache[clipId] && _sessionAudioCache[clipId].vaultId) || null
    };

    var msgs = apiBridge.getMessages();
    msgs.push({
      role: 'user',
      content: displayMsg,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      audioMeta: staged ? audioMeta : null
    });
    apiBridge.renderChat();

    var engineMode = (document.getElementById('vai-chat-engine-select') && document.getElementById('vai-chat-engine-select').value) || getAudioSettings().engineMode || 'auto';

    var activeImageParts = (apiBridge && typeof apiBridge.getImageParts === 'function')
      ? apiBridge.getImageParts()
      : null;

    _executeAudioChatAttempt({
      clipId: clipId,
      isFirstUpload: !!staged,
      preset: preset,
      userPrompt: userPrompt,
      wantSaveVault: wantSaveVault,
      engineMode: engineMode,
      imageParts: activeImageParts,
      audioMeta: audioMeta
    }, apiBridge);

    return true;
  }

  function renderBubbleAudioAttachment(bubbleEl, audioMeta) {
    if (!bubbleEl || !audioMeta) return;
    var wrap = document.createElement('div');
    wrap.className = 'vai-bubble-audio-pill';

    var head = document.createElement('div');
    head.className = 'vai-bubble-audio-head';
    head.innerHTML =
      '<span>🎙️ ' + escapeHtml(audioMeta.name || 'ملف صوتي') + '</span>' +
      '<span>' + formatDuration(audioMeta.durationSec) + ' • ' + formatBytes(audioMeta.sizeBytes) + '</span>';
    wrap.appendChild(head);

    var sess = audioMeta.clipId && _sessionAudioCache[audioMeta.clipId];
    if (sess && sess.objectUrl) {
      var audioEl = document.createElement('audio');
      audioEl.controls = true;
      audioEl.src = sess.objectUrl;
      wrap.appendChild(audioEl);
    } else if (audioMeta.vaultId) {
      var loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'vai-mini-pill-btn';
      loadBtn.textContent = '▶ استماع من خزنة الصوتيات';
      loadBtn.onclick = async function () {
        var clip = await AudioVault.getClip(audioMeta.vaultId);
        if (!clip || !clip.blob) {
          notify('تم حذف هذا الصوت من الخزنة.', 'warning');
          return;
        }
        var url = URL.createObjectURL(clip.blob);
        var a = document.createElement('audio');
        a.controls = true;
        a.autoplay = true;
        a.src = url;
        loadBtn.replaceWith(a);
      };
      wrap.appendChild(loadBtn);
    }

    bubbleEl.insertBefore(wrap, bubbleEl.firstChild);
  }

  // --------------------------------------------------------------------------
  // 8. Quick Voice Capture & Free Live Dictation Floating Dock (Editor Toolbar)
  // --------------------------------------------------------------------------
  var _quickDockMode = 'ai'; // 'ai' | 'dictation'
  var _quickPreset = 'structured';
  var _quickStaged = null;
  var _recognition = null;
  var _isDictating = false;

  function ensureQuickDockDOM() {
    if (document.getElementById('vai-quick-dock')) return;
    var dock = document.createElement('div');
    dock.id = 'vai-quick-dock';
    dock.className = 'vai-quick-dock';
    document.body.appendChild(dock);
    renderQuickDock();
  }

  function renderQuickDock() {
    var dock = document.getElementById('vai-quick-dock');
    if (!dock) return;

    var settings = getAudioSettings();
    var isRec = RecorderEngine.isRecording() && RecorderEngine.activeOwner === 'quick';
    var SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

    var bodyHtml = '';
    if (_quickDockMode === 'ai') {
      var presets = [
        { id: 'structured', label: '✨ ملاحظة منظّمة' },
        { id: 'verbatim', label: '📝 تفريغ حرفي' },
        { id: 'mermaid', label: '🧠 ملخص + Mermaid' },
        { id: 'lang_card', label: '🌍 بطاقة لغة' }
      ].map(function (p) {
        return '<button type="button" class="vai-preset-chip ' + (_quickPreset === p.id ? 'is-active' : '') + '" data-qpreset="' + p.id + '">' + p.label + '</button>';
      }).join('');

      bodyHtml =
        '<div class="vai-preset-row">' + presets + '</div>' +
        '<div class="vai-qd-row">' +
          '<button type="button" class="vai-qd-primary-btn ' + (isRec ? 'is-live' : '') + '" id="vai-qd-rec-btn">' +
            (isRec ? '⏹ إيقاف وتحليل (<span id="vai-qd-timer">' + formatDuration(RecorderEngine.getElapsedSec()) + '</span>)' : '🎙️ ابدأ التسجيل الذكي') +
          '</button>' +
          '<button type="button" class="vai-qd-secondary-btn" id="vai-qd-upload-btn">🎵 رفع ملف</button>' +
          '<select class="vai-engine-select" id="vai-qd-target-mode" title="أين يُدرج الناتج؟">' +
            '<option value="cursor">عند المؤشر</option>' +
            '<option value="chamber">حجرة / ملف جديد</option>' +
          '</select>' +
        '</div>' +
        '<input type="file" id="vai-qd-file-input" accept="audio/*,.mp3,.wav,.m4a,.ogg,.webm,.aac,.flac" style="display:none;">' +
        '<div class="vai-qd-status" id="vai-qd-status"></div>';
    } else {
      bodyHtml =
        '<div class="vai-qd-row">' +
          '<select class="vai-engine-select" id="vai-dict-lang">' +
            '<option value="ar-SA" ' + (settings.speechLang === 'ar-SA' ? 'selected' : '') + '>العربية</option>' +
            '<option value="de-AT" ' + (settings.speechLang === 'de-AT' ? 'selected' : '') + '>الألمانية (النمسا)</option>' +
            '<option value="de-DE" ' + (settings.speechLang === 'de-DE' ? 'selected' : '') + '>الألمانية (ألمانيا)</option>' +
            '<option value="en-US" ' + (settings.speechLang === 'en-US' ? 'selected' : '') + '>English (US)</option>' +
          '</select>' +
          '<button type="button" class="vai-qd-primary-btn ' + (_isDictating ? 'is-live' : '') + '" id="vai-dict-toggle-btn" ' + (!SpeechRec ? 'disabled' : '') + '>' +
            (_isDictating ? '⏹ إيقاف الإملاء الحي' : '🗣️ بدء الإملاء الحي (مجاني 100%)') +
          '</button>' +
        '</div>' +
        '<div class="vai-dict-interim" id="vai-dict-interim">' +
          (SpeechRec
            ? (_isDictating ? 'جاري الاستماع والكتابة مباشرة داخل المحرر...' : 'اضغط بدء وتكلّم ليُكتب النص فوراً عند المؤشر دون استهلاك حصة API.')
            : '⚠️ متصفحك لا يدعم Web Speech API للإملاء الفوري — استخدم تبويب «تسجيل AI ذكي» المجاور، فهو يعمل على جميع المتصفحات!') +
        '</div>';
    }

    dock.innerHTML =
      '<div class="vai-qd-header">' +
        '<div class="vai-qd-tabs">' +
          '<button type="button" class="vai-qd-tab ' + (_quickDockMode === 'ai' ? 'is-active' : '') + '" data-qtab="ai">🎙️ تسجيل AI ذكي</button>' +
          '<button type="button" class="vai-qd-tab ' + (_quickDockMode === 'dictation' ? 'is-active' : '') + '" data-qtab="dictation">🗣️ إملاء حي مجاني</button>' +
        '</div>' +
        '<button type="button" class="ai-chat-close-btn" id="vai-qd-close-btn" title="إغلاق">✕</button>' +
      '</div>' +
      '<div class="vai-qd-body">' + bodyHtml + '</div>';

    dock.querySelectorAll('.vai-qd-tab').forEach(function (t) {
      t.addEventListener('click', function () {
        var targetMode = t.getAttribute('data-qtab');
        if (targetMode === _quickDockMode) return;
        stopDictation();
        if (RecorderEngine.isRecording() && RecorderEngine.activeOwner === 'quick') RecorderEngine.cancel();
        _quickDockMode = targetMode;
        renderQuickDock();
      });
    });

    document.getElementById('vai-qd-close-btn').addEventListener('click', closeQuickDock);

    if (_quickDockMode === 'ai') {
      dock.querySelectorAll('[data-qpreset]').forEach(function (b) {
        b.addEventListener('click', function () {
          _quickPreset = b.getAttribute('data-qpreset');
          renderQuickDock();
        });
      });

      var recBtn = document.getElementById('vai-qd-rec-btn');
      var upBtn = document.getElementById('vai-qd-upload-btn');
      var fileInp = document.getElementById('vai-qd-file-input');

      recBtn.addEventListener('click', handleQuickRecordToggle);
      upBtn.addEventListener('click', function () {
        fileInp.value = '';
        fileInp.click();
      });
      fileInp.addEventListener('change', async function (e) {
        var f = e.target.files && e.target.files[0];
        if (!f) return;
        var norm = normalizeAudioMeta(f, f.name);
        await processQuickAudioBlob(f, norm.fileName);
      });
    } else {
      var langSel = document.getElementById('vai-dict-lang');
      langSel.addEventListener('change', function () {
        saveAudioSettings({ speechLang: this.value });
      });
      var dictBtn = document.getElementById('vai-dict-toggle-btn');
      if (dictBtn) dictBtn.addEventListener('click', toggleLiveDictation);
    }
  }

  async function handleQuickRecordToggle() {
    var toolbarBtn = document.getElementById('btn-toolbar-voice-capture');
    if (RecorderEngine.isRecording() && RecorderEngine.activeOwner === 'quick') {
      try {
        var rec = await RecorderEngine.stop();
        if (toolbarBtn) toolbarBtn.classList.remove('is-recording');
        renderQuickDock();
        if (rec) await processQuickAudioBlob(rec.blob, rec.fileName);
      } catch (err) {
        if (toolbarBtn) toolbarBtn.classList.remove('is-recording');
        renderQuickDock();
        setQuickStatus('⚠️ ' + err.message);
      }
      return;
    }

    try {
      await RecorderEngine.start('quick', {
        onTick: function (sec) {
          var tEl = document.getElementById('vai-qd-timer');
          if (tEl) tEl.textContent = formatDuration(sec);
        }
      });
      if (toolbarBtn) toolbarBtn.classList.add('is-recording');
      renderQuickDock();
    } catch (err) {
      if (toolbarBtn) toolbarBtn.classList.remove('is-recording');
      notify(err.message, 'error', 3500);
    }
  }

  var _quickAbortCtrl = null;
  var _quickReqSeq = 0;
  var _lastQuickAttempt = null;

  function _renderStatusWithControls(el, msg, ctrlOpts) {
    if (!el) return;
    ctrlOpts = ctrlOpts || {};
    var stopHtml = ctrlOpts.onStopFn
      ? '<button type="button" class="vai-ctrl-icon-btn vai-ctrl-stop" data-vai-stop="1" title="إيقاف الطلب فوراً" aria-label="إيقاف">' +
          '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>' +
        '</button>'
      : '';
    var retryHtml = ctrlOpts.onRetryFn
      ? '<button type="button" class="vai-ctrl-icon-btn vai-ctrl-retry" data-vai-retry="1" title="إعادة المحاولة" aria-label="إعادة المحاولة">' +
          '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline></svg>' +
        '</button>'
      : '';
    el.innerHTML =
      '<div class="vai-qd-status-row">' +
        '<span class="ai-typing-label">' + escapeHtml(msg) + '</span>' +
        ((stopHtml || retryHtml) ? '<span class="vai-typing-ctrl-icons">' + stopHtml + retryHtml + '</span>' : '') +
      '</div>';
    var sBtn = el.querySelector('[data-vai-stop]');
    if (sBtn && ctrlOpts.onStopFn) sBtn.onclick = ctrlOpts.onStopFn;
    var rBtn = el.querySelector('[data-vai-retry]');
    if (rBtn && ctrlOpts.onRetryFn) rBtn.onclick = ctrlOpts.onRetryFn;
  }

  function setQuickStatus(msg, showStopRetry) {
    var st = document.getElementById('vai-qd-status');
    if (!st) return;
    if (!msg) {
      st.classList.remove('is-visible');
      st.innerHTML = '';
    } else {
      _renderStatusWithControls(st, msg, {
        onStopFn: showStopRetry ? stopQuickAudioAnalysis : null,
        onRetryFn: (_lastQuickAttempt && (showStopRetry || String(msg).startsWith('⚠️') || String(msg).startsWith('⏹️'))) ? retryQuickAudioAnalysis : null
      });
      st.classList.add('is-visible');
    }
  }

  function stopQuickAudioAnalysis() {
    _quickReqSeq++;
    if (_quickAbortCtrl) {
      try { _quickAbortCtrl.abort(); } catch (_) {}
      _quickAbortCtrl = null;
    }
    var recBtn = document.getElementById('vai-qd-rec-btn');
    var upBtn = document.getElementById('vai-qd-upload-btn');
    if (recBtn) recBtn.disabled = false;
    if (upBtn) upBtn.disabled = false;
    setQuickStatus('⏹️ تم إيقاف التحليل.', false);
  }

  function retryQuickAudioAnalysis() {
    if (!_lastQuickAttempt) return;
    processQuickAudioBlob(_lastQuickAttempt.blob, _lastQuickAttempt.fileName);
  }

  async function processQuickAudioBlob(blob, fileName) {
    _lastQuickAttempt = { blob: blob, fileName: fileName };
    var mySeq = ++_quickReqSeq;
    if (_quickAbortCtrl) { try { _quickAbortCtrl.abort(); } catch (_) {} }
    _quickAbortCtrl = new AbortController();

    var recBtn = document.getElementById('vai-qd-rec-btn');
    var upBtn = document.getElementById('vai-qd-upload-btn');
    var destSel = document.getElementById('vai-qd-target-mode');
    var dest = destSel ? destSel.value : 'cursor';
    if (recBtn) recBtn.disabled = true;
    if (upBtn) upBtn.disabled = true;

    setQuickStatus('جاري تجهيز وإرسال الصوت...', true);

    try {
      var res = await analyzeAudio({
        blob: blob,
        fileName: fileName,
        preset: _quickPreset,
        signal: _quickAbortCtrl.signal,
        onProgress: function (m) {
          if (mySeq === _quickReqSeq) setQuickStatus(m, true);
        }
      });

      if (mySeq !== _quickReqSeq) return;

      if (dest === 'chamber' && typeof window.insertContentInNewChamberOrFile === 'function') {
        window.insertContentInNewChamberOrFile(res.text);
        setQuickStatus('✅ تم التحليل والحفظ في حجرة/ملف جديد (' + res.engineUsed + ')', false);
      } else {
        insertTextToEditor(res.text);
        setQuickStatus('✅ تم التحليل والإدراج في المحرر (' + res.engineUsed + ')', false);
        notify('تم إدراج النص الصوتي بنجاح ✓', 'success');
      }
    } catch (err) {
      if (mySeq !== _quickReqSeq) return;
      if (err && (err.name === 'AbortError' || err.message === 'تم إلغاء الطلب')) return;
      setQuickStatus('⚠️ ' + (err && err.message ? err.message : 'تعذر التحليل'), false);
      notify(err.message || 'فشل التحليل الصوتي', 'error');
    } finally {
      if (mySeq === _quickReqSeq) {
        if (recBtn) recBtn.disabled = false;
        if (upBtn) upBtn.disabled = false;
      }
    }
  }

  function stopDictation() {
    _isDictating = false;
    if (_recognition) {
      try { _recognition.onend = null; _recognition.stop(); } catch (_) {}
      _recognition = null;
    }
  }

  function toggleLiveDictation() {
    if (_isDictating) {
      stopDictation();
      renderQuickDock();
      return;
    }
    var SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) return;

    var langEl = document.getElementById('vai-dict-lang');
    var lang = (langEl && langEl.value) || getAudioSettings().speechLang || 'ar-SA';
    var interimEl = document.getElementById('vai-dict-interim');

    var rec = new SpeechRec();
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;

    rec.onresult = function (event) {
      var interimText = '';
      for (var i = event.resultIndex; i < event.results.length; i++) {
        var r = event.results[i];
        var chunk = r[0] && r[0].transcript ? r[0].transcript : '';
        if (r.isFinal) {
          var cleanFinal = chunk.trim();
          if (cleanFinal) {
            if (typeof window.insertFormat === 'function') {
              window.insertFormat('', '', cleanFinal + ' ');
            } else {
              insertTextToEditor(cleanFinal + ' ');
            }
          }
        } else {
          interimText += chunk;
        }
      }
      var iBox = document.getElementById('vai-dict-interim');
      if (iBox) iBox.textContent = interimText || 'جاري الاستماع والكتابة داخل المحرر...';
    };

    rec.onerror = function (ev) {
      if (ev.error === 'not-allowed') {
        notify('اسمح باستخدام الميكروفون للإملاء الحي.', 'error');
      } else {
        notify('توقف الإملاء الحي: ' + ev.error, 'warning');
      }
      stopDictation();
      renderQuickDock();
    };

    rec.onend = function () {
      if (_isDictating) {
        try { rec.start(); } catch (_) { stopDictation(); renderQuickDock(); }
      }
    };

    try {
      rec.start();
      _recognition = rec;
      _isDictating = true;
      renderQuickDock();
    } catch (err) {
      notify('تعذر تشغيل الإملاء الحي: ' + err.message, 'error');
    }
  }

  function toggleQuickDock() {
    ensureQuickDockDOM();
    var dock = document.getElementById('vai-quick-dock');
    if (!dock) return;
    if (dock.classList.contains('is-open')) {
      closeQuickDock();
    } else {
      dock.style.display = 'flex';
      requestAnimationFrame(function () { dock.classList.add('is-open'); });
      renderQuickDock();
    }
  }

  function closeQuickDock() {
    stopDictation();
    if (RecorderEngine.isRecording() && RecorderEngine.activeOwner === 'quick') {
      RecorderEngine.cancel();
    }
    var toolbarBtn = document.getElementById('btn-toolbar-voice-capture');
    if (toolbarBtn) toolbarBtn.classList.remove('is-recording');
    var dock = document.getElementById('vai-quick-dock');
    if (!dock) return;
    dock.classList.remove('is-open');
    setTimeout(function () {
      if (!dock.classList.contains('is-open')) dock.style.display = 'none';
    }, 220);
  }

  // --------------------------------------------------------------------------
  // 9. Reverse Pronunciation Coach Modal (Idea #3)
  // --------------------------------------------------------------------------
  var _coachState = { phrase: '', lang: 'de-AT', lastBlob: null, lastUrl: null, lastReport: '' };

  function ensureCoachModalDOM() {
    if (document.getElementById('vai-coach-overlay')) return;
    var el = document.createElement('div');
    el.id = 'vai-coach-overlay';
    el.className = 'vai-coach-overlay';
    el.innerHTML =
      '<div class="vai-coach-modal" onclick="event.stopPropagation()">' +
        '<div class="vai-coach-header">' +
          '<h3>🎙️ مدرّب النطق العكسي (تقييم ذكي لصوتك)</h3>' +
          '<button type="button" class="ai-chat-close-btn" id="vai-coach-close">✕</button>' +
        '</div>' +
        '<div class="vai-coach-body">' +
          '<div class="vai-coach-target-card">' +
            '<div class="vai-coach-target-text" id="vai-coach-phrase"></div>' +
            '<div class="vai-coach-target-actions">' +
              '<span class="vai-staged-sub" id="vai-coach-lang-badge"></span>' +
              '<div style="display:inline-flex; gap:6px;">' +
                '<button type="button" class="vai-mini-pill-btn" id="vai-coach-listen-btn">🔊 استمع أولاً</button>' +
                '<button type="button" class="vai-mini-pill-btn" id="vai-coach-slow-btn">🐢 بطيء 0.6×</button>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="vai-coach-mic-zone">' +
            '<button type="button" class="vai-coach-mic-btn" id="vai-coach-mic-btn" title="اضغط لبدء تسجيل نطقك ثم اضغط للإيقاف والتقييم">' +
              '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2">' +
                '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"></path>' +
                '<path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>' +
                '<line x1="12" y1="19" x2="12" y2="22"></line>' +
              '</svg>' +
            '</button>' +
            '<div id="vai-coach-mic-hint" style="font-size:12.5px; font-weight:600; color:var(--text-secondary)">اضغط الميكروفون واقرأ الجملة بصوتك، ثم اضغط مجدداً للتقييم الفوري</div>' +
            '<div id="vai-coach-playback-wrap" style="width:100%; display:none;"></div>' +
          '</div>' +
          '<div class="vai-coach-result" id="vai-coach-result"></div>' +
          '<div id="vai-coach-save-row" style="display:none; justify-content:flex-end; gap:8px;">' +
            '<button type="button" class="vai-mini-pill-btn" id="vai-coach-retry-btn">🔄 حاول مجدداً</button>' +
            '<button type="button" class="vai-quick-go-btn" id="vai-coach-insert-btn">📥 إدراج التقييم في المحرر</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    document.body.appendChild(el);
    el.addEventListener('click', closePronunciationCoach);
    document.getElementById('vai-coach-close').addEventListener('click', closePronunciationCoach);

    document.getElementById('vai-coach-listen-btn').addEventListener('click', function () {
      if (typeof window.speakPronunciation === 'function') {
        window.speakPronunciation(_coachState.phrase, this, _coachState.lang);
      }
    });
    document.getElementById('vai-coach-slow-btn').addEventListener('click', function () {
      if (typeof window.speakText === 'function') {
        window.speakText(_coachState.phrase, _coachState.lang, { rateOverride: 0.6 });
      } else if (typeof window.speakPronunciation === 'function') {
        window.speakPronunciation(_coachState.phrase, this, _coachState.lang);
      }
    });
    document.getElementById('vai-coach-mic-btn').addEventListener('click', toggleCoachRecord);
    document.getElementById('vai-coach-retry-btn').addEventListener('click', function () {
      var resEl = document.getElementById('vai-coach-result');
      var saveRow = document.getElementById('vai-coach-save-row');
      if (resEl) resEl.classList.remove('is-visible');
      if (saveRow) saveRow.style.display = 'none';
    });
    document.getElementById('vai-coach-insert-btn').addEventListener('click', function () {
      if (!_coachState.lastReport) return;
      var block = '\n\n> 🎙️ **تقييم النطق للعبارة:** `' + _coachState.phrase + '`\n\n' + _coachState.lastReport + '\n';
      insertTextToEditor(block);
      notify('تم حفظ تقييم النطق في المحرر ✓', 'success');
    });
  }

  function openPronunciationCoach(phrase, lang) {
    if (!phrase || !String(phrase).trim()) return;
    if (!getGeminiKeys().length) {
      notify('مدرّب النطق يستمع لمخارج صوتك عبر Gemini — أضف مفتاح Gemini API في الإعدادات أولاً ⚙️', 'warning', 3500);
      return;
    }
    ensureCoachModalDOM();

    _coachState.phrase = String(phrase).trim();
    _coachState.lang = lang || 'de-AT';
    _coachState.lastReport = '';

    document.getElementById('vai-coach-phrase').textContent = _coachState.phrase;
    document.getElementById('vai-coach-lang-badge').textContent = 'اللغة المستهدفة: ' + _coachState.lang;
    var resEl = document.getElementById('vai-coach-result');
    var saveRow = document.getElementById('vai-coach-save-row');
    var pbWrap = document.getElementById('vai-coach-playback-wrap');
    if (resEl) { resEl.classList.remove('is-visible'); resEl.innerHTML = ''; }
    if (saveRow) saveRow.style.display = 'none';
    if (pbWrap) { pbWrap.style.display = 'none'; pbWrap.innerHTML = ''; }

    document.getElementById('vai-coach-overlay').classList.add('is-open');
  }

  var _coachAbortCtrl = null;
  var _coachReqSeq = 0;
  var _coachLastFileName = '';

  function _evaluateCoachRecording(blob, fileName) {
    var hintEl = document.getElementById('vai-coach-mic-hint');
    var resEl = document.getElementById('vai-coach-result');
    var saveRow = document.getElementById('vai-coach-save-row');
    if (!blob || !resEl) return;

    var mySeq = ++_coachReqSeq;
    if (_coachAbortCtrl) { try { _coachAbortCtrl.abort(); } catch (_) {} }
    _coachAbortCtrl = new AbortController();

    hintEl.textContent = 'جاري تحليل مخارج الحروف وتقييم نطقك...';
    resEl.innerHTML = '';
    _renderStatusWithControls(resEl, 'يستمع Gemini لنطقك الآن...', {
      onStopFn: function () {
        _coachReqSeq++;
        if (_coachAbortCtrl) { try { _coachAbortCtrl.abort(); } catch (_) {} _coachAbortCtrl = null; }
        _renderStatusWithControls(resEl, '⏹️ تم إيقاف التقييم.', {
          onRetryFn: function () { _evaluateCoachRecording(_coachState.lastBlob, _coachLastFileName); }
        });
        hintEl.textContent = 'تم إيقاف الطلب — يمكنك إعادة المحاولة أو التسجيل مجدداً';
      },
      onRetryFn: function () { _evaluateCoachRecording(_coachState.lastBlob, _coachLastFileName); }
    });
    resEl.classList.add('is-visible');

    analyzeAudio({
      blob: blob,
      fileName: fileName,
      preset: 'pronunciation_coach',
      targetPhrase: _coachState.phrase,
      targetLang: _coachState.lang,
      signal: _coachAbortCtrl.signal
    }).then(function (result) {
      if (mySeq !== _coachReqSeq) return;
      _coachState.lastReport = result.text;
      if (typeof marked !== 'undefined') {
        var coachHtml = marked.parse(result.text);
        if (window.VienixSecurity && typeof window.VienixSecurity.sanitizeChatHtml === 'function') {
          coachHtml = window.VienixSecurity.sanitizeChatHtml(coachHtml);
        }
        resEl.innerHTML = coachHtml;
      } else {
        resEl.textContent = result.text;
      }
      saveRow.style.display = 'flex';
      hintEl.textContent = 'اكتمل التقييم — اسمع تسجيلك وقارنه بالملاحظات أعلاه!';
    }).catch(function (err) {
      if (mySeq !== _coachReqSeq) return;
      if (err && (err.name === 'AbortError' || err.message === 'تم إلغاء الطلب')) return;
      _renderStatusWithControls(resEl, '⚠️ ' + (err && err.message ? err.message : 'حدث خطأ أثناء تقييم النطق'), {
        onRetryFn: function () { _evaluateCoachRecording(_coachState.lastBlob, _coachLastFileName); }
      });
      resEl.classList.add('is-visible');
      hintEl.textContent = 'تعذر إتمام التقييم — اضغط إعادة المحاولة أو سجّل مجدداً';
    });
  }

  function closePronunciationCoach() {
    _coachReqSeq++;
    if (_coachAbortCtrl) { try { _coachAbortCtrl.abort(); } catch (_) {} _coachAbortCtrl = null; }
    if (RecorderEngine.isRecording() && RecorderEngine.activeOwner === 'coach') {
      RecorderEngine.cancel();
    }
    var micBtn = document.getElementById('vai-coach-mic-btn');
    if (micBtn) micBtn.classList.remove('is-recording');
    if (_coachState.lastUrl) {
      try { URL.revokeObjectURL(_coachState.lastUrl); } catch (_) {}
      _coachState.lastUrl = null;
    }
    var ov = document.getElementById('vai-coach-overlay');
    if (ov) ov.classList.remove('is-open');
  }

  async function toggleCoachRecord() {
    var micBtn = document.getElementById('vai-coach-mic-btn');
    var hintEl = document.getElementById('vai-coach-mic-hint');
    var resEl = document.getElementById('vai-coach-result');
    var saveRow = document.getElementById('vai-coach-save-row');
    var pbWrap = document.getElementById('vai-coach-playback-wrap');

    if (RecorderEngine.isRecording() && RecorderEngine.activeOwner === 'coach') {
      try {
        var rec = await RecorderEngine.stop();
        micBtn.classList.remove('is-recording');
        if (!rec) return;

        if (_coachState.lastUrl) {
          try { URL.revokeObjectURL(_coachState.lastUrl); } catch (_) {}
        }
        _coachState.lastBlob = rec.blob;
        _coachLastFileName = rec.fileName;
        _coachState.lastUrl = URL.createObjectURL(rec.blob);
        pbWrap.innerHTML = '<audio class="vai-audio-player" controls src="' + _coachState.lastUrl + '"></audio>';
        pbWrap.style.display = 'block';

        _evaluateCoachRecording(rec.blob, rec.fileName);
      } catch (err) {
        micBtn.classList.remove('is-recording');
        _renderStatusWithControls(resEl, '⚠️ ' + (err && err.message ? err.message : 'حدث خطأ أثناء تقييم النطق'), {});
        resEl.classList.add('is-visible');
        hintEl.textContent = 'اضغط الميكروفون للمحاولة مجدداً';
      }
      return;
    }

    try {
      await RecorderEngine.start('coach', {
        onTick: function (sec) {
          hintEl.textContent = '🎙️ جاري التسجيل الآن: ' + formatDuration(sec) + ' — اضغط الميكروفون عند الانتهاء';
        }
      });
      micBtn.classList.add('is-recording');
      resEl.classList.remove('is-visible');
      saveRow.style.display = 'none';
    } catch (err) {
      micBtn.classList.remove('is-recording');
      notify(err.message, 'error', 3500);
    }
  }

  // --------------------------------------------------------------------------
  // 10. Settings UI & Isolated Audio Vault Manager + testApiKey('groq'|'google')
  // --------------------------------------------------------------------------
  async function refreshVaultUI() {
    var summaryEl = document.getElementById('vai-vault-summary-text');
    var listEl = document.getElementById('vai-vault-list');
    var clearBtn = document.getElementById('vai-vault-clear-btn');
    if (!summaryEl || !listEl) return;

    var stats = await AudioVault.getVaultStats();
    summaryEl.textContent = stats.count + ' مقطع محفوظ (' + formatBytes(stats.totalBytes) + ') في خزنة معزولة عن سرعة التشغيل';
    if (clearBtn) clearBtn.style.display = stats.count > 0 ? 'inline-flex' : 'none';

    if (!stats.items.length) {
      listEl.innerHTML = '<div style="font-size:12px; color:var(--text-muted); text-align:center; padding:8px;">الخزنة فارغة (0 بايت) — يتم حذف الأصوات تلقائياً بعد تحويلها لنص.</div>';
      return;
    }

    listEl.innerHTML = '';
    stats.items.forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'vai-vault-item';
      row.innerHTML =
        '<div class="vai-vault-item-info">' +
          '<div class="vai-vault-item-title">' + escapeHtml(item.name) + '</div>' +
          '<div class="vai-vault-item-sub">' + formatDuration(item.durationSec) + ' • ' + formatBytes(item.sizeBytes) + '</div>' +
        '</div>' +
        '<div style="display:inline-flex; gap:6px; align-items:center;">' +
          '<button type="button" class="vai-mini-pill-btn vai-v-play">▶</button>' +
          '<button type="button" class="vai-mini-pill-btn vai-v-dl" title="تنزيل للجهاز">⬇</button>' +
          '<button type="button" class="vai-remove-btn vai-v-del" title="حذف">✕</button>' +
        '</div>';

      row.querySelector('.vai-v-play').onclick = async function () {
        var clip = await AudioVault.getClip(item.id);
        if (!clip || !clip.blob) return;
        var url = URL.createObjectURL(clip.blob);
        var a = document.createElement('audio');
        a.controls = true;
        a.autoplay = true;
        a.className = 'vai-audio-player';
        a.src = url;
        row.replaceWith(a);
      };
      row.querySelector('.vai-v-dl').onclick = async function () {
        var clip = await AudioVault.getClip(item.id);
        if (!clip || !clip.blob) return;
        var url = URL.createObjectURL(clip.blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = item.name || (item.id + '.webm');
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      };
      row.querySelector('.vai-v-del').onclick = async function () {
        await AudioVault.deleteClip(item.id);
        refreshVaultUI();
        notify('تم حذف المقطع من الخزنة ✓', 'info');
      };

      listEl.appendChild(row);
    });
  }

  function syncAudioSettingsUI() {
    var s = getAudioSettings();
    var eng = document.getElementById('s-vai-engine-mode');
    if (eng) eng.value = s.engineMode || 'auto';
    var ret = document.getElementById('s-vai-retain-default');
    if (ret) ret.checked = !!s.retainByDefault;
    refreshVaultUI();
  }

  function bindSettingsEvents() {
    var eng = document.getElementById('s-vai-engine-mode');
    if (eng && !eng._vaiBound) {
      eng._vaiBound = true;
      eng.addEventListener('change', function () {
        saveAudioSettings({ engineMode: this.value });
        notify('تم تحديث محرك الصوت الافتراضي ✓', 'success', 1600);
      });
    }
    var ret = document.getElementById('s-vai-retain-default');
    if (ret && !ret._vaiBound) {
      ret._vaiBound = true;
      ret.addEventListener('change', function () {
        saveAudioSettings({ retainByDefault: !!this.checked });
      });
    }
    var clearBtn = document.getElementById('vai-vault-clear-btn');
    if (clearBtn && !clearBtn._vaiBound) {
      clearBtn._vaiBound = true;
      clearBtn.addEventListener('click', async function () {
        if (!confirm('هل تريد تفريغ جميع المقاطع المحفوظة من خزنة الصوتيات؟ (النصوص في المحرر لن تتأثر)')) return;
        await AudioVault.clearAll();
        refreshVaultUI();
        notify('تم تفريغ خزنة الصوتيات بنجاح ✓', 'success');
      });
    }
  }

  // Provide clean implementation of testApiKey('groq'|'google') referenced in Settings API tab
  if (typeof window.testApiKey !== 'function') {
    window.testApiKey = async function (provider) {
      if (provider === 'groq') {
        var key = getGroqKey();
        if (!key) {
          notify('أدخل مفتاح Groq API أولاً للاختبار', 'warning');
          return;
        }
        notify('جاري اختبار مفتاح Groq API...', 'info', 2000);
        try {
          var res = await fetch('https://api.groq.com/openai/v1/models', {
            method: 'GET',
            headers: { 'Authorization': 'Bearer ' + key }
          });
          if (res.ok) {
            notify('✅ مفتاح Groq API صحيح وشغال (Whisper + LLM جاهز)!', 'success', 3200);
          } else if (res.status === 401 || res.status === 403) {
            notify('❌ مفتاح Groq غير صالح أو منتهي الصلاحية (' + res.status + ')', 'error', 3500);
          } else {
            notify('⚠️ استجابة Groq: ' + res.status, 'warning', 3200);
          }
        } catch (err) {
          notify('تعذر الاتصال بـ Groq: ' + err.message, 'error', 3500);
        }
      } else if (provider === 'google') {
        var gKey = getGoogleTtsKey();
        if (!gKey) {
          notify('أدخل مفتاح Google Cloud TTS أولاً للاختبار', 'warning');
          return;
        }
        notify('جاري اختبار مفتاح Google TTS...', 'info', 2000);
        try {
          var gRes = await fetch('https://texttospeech.googleapis.com/v1/voices?key=' + encodeURIComponent(gKey));
          if (gRes.ok) {
            notify('✅ مفتاح Google Cloud TTS صحيح وشغال!', 'success', 3000);
          } else {
            notify('❌ المفتاح مرفوض أو الخدمة غير مفعلة (' + gRes.status + ')', 'error', 3500);
          }
        } catch (err) {
          notify('تعذر الاتصال بـ Google TTS: ' + err.message, 'error', 3500);
        }
      }
    };
  }

  // --------------------------------------------------------------------------
  // 11. Safe Cleanup & Initialization
  // --------------------------------------------------------------------------
  window.addEventListener('beforeunload', function () {
    RecorderEngine.cancel();
    stopDictation();
  });

  function initAudioAI() {
    ensureAskAiModalDOM();
    bindSettingsEvents();
    syncAudioSettingsUI();
    var prev = document.getElementById('preview-content');
    if (prev) hydrateSavedAudioMarkers(prev);
    var classicOut = document.getElementById('classic-output');
    if (classicOut) hydrateSavedAudioMarkers(classicOut);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAudioAI);
  } else {
    initAudioAI();
  }

  window.VienixAudioAI = {
    AudioVault: AudioVault,
    RecorderEngine: RecorderEngine,
    analyzeAudio: analyzeAudio,
    getAudioSettings: getAudioSettings,
    saveAudioSettings: saveAudioSettings,
    syncAudioSettingsUI: syncAudioSettingsUI,
    refreshVaultUI: refreshVaultUI,
    toggleQuickDock: toggleQuickDock,
    closeQuickDock: closeQuickDock,
    openPronunciationCoach: openPronunciationCoach,
    closePronunciationCoach: closePronunciationCoach,
    hydrateSavedAudioMarkers: hydrateSavedAudioMarkers,
    handleAskAiSubmit: handleAskAiSubmit,
    abortActiveRequest: function () {
      _audioChatReqSeq++;
      if (_abortController) {
        try { _abortController.abort(); } catch (_) {}
        _abortController = null;
      }
    },
    retryLastAudioAttempt: function (apiBridge) {
      if (_lastAudioAttempt && apiBridge) {
        _executeAudioChatAttempt(_lastAudioAttempt, apiBridge);
      }
    },
    renderBubbleAudioAttachment: renderBubbleAudioAttachment,
    ensureAskAiModalDOM: ensureAskAiModalDOM,
    detachSessionAudio: function () { clearSessionAudioContext(false); },
    onAskAiModalContextSwitch: function (isSameContext) {
      if (!isSameContext) {
        clearSessionAudioContext(false);
        _lastAudioAttempt = null;
      }
      if (RecorderEngine.isRecording() && RecorderEngine.activeOwner === 'chat') {
        RecorderEngine.cancel();
      }
      renderChatStagingUI();
    },
    onAskAiModalClose: function () {
      _audioChatReqSeq++;
      if (RecorderEngine.isRecording() && RecorderEngine.activeOwner === 'chat') {
        RecorderEngine.cancel();
      }
      if (_abortController) {
        try { _abortController.abort(); } catch (_) {}
        _abortController = null;
      }
      renderChatStagingUI();
    },
    onAskAiChatCleared: function () {
      _audioChatReqSeq++;
      _lastAudioAttempt = null;
      clearSessionAudioContext(true);
    }
  };
})();
