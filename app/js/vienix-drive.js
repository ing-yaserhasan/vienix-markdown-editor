/**
 * ============================================================================
 * Vienix Markdown Editor - Google Drive Cloud Sync Engine (Phase 2 - Robust)
 * ============================================================================
 * Architecture: Local-First + Personal Cloud (Zero Servers, Zero Leaks)
 *  - Scope: https://www.googleapis.com/auth/drive.file (Strictly isolated to app files)
 *  - Google Identity Services (GIS) OAuth 2.0 Token Client with Auto Refresh
 *  - App Folder: 'Vienix Notes' on Google Drive
 *  - Automatic Drive Versioning (PATCH media generates automatic revision history)
 *  - Exact Chamber Mapping: Tracks and updates existing Drive files by Chamber number
 *  - Honest Error Reporting: No fake successes or silent swallows
 *  - Bi-directional Smart Sync: Force Push, Force Pull, and Auto Smart Sync
 * ============================================================================
 */

(function () {
  'use strict';

  const DRIVE_FOLDER_NAME = 'Vienix Notes';
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const GIS_SDK_URL = 'https://accounts.google.com/gsi/client';
  const DEFAULT_CLIENT_ID = '910465707186-ku2139v0blb6m9pkomehfc1dmdnp9lv5.apps.googleusercontent.com';

  let tokenClient = null;
  let autoSyncDebounceTimer = null;
  let queuedSyncOptions = null;
  let tokenRequestResolvers = [];
  let tokenRequestTimer = null;
  let resumeListenersBound = false;

  const SESSION_ONLY_KEYS = new Set([
    'vienix_drive_token',
    'vienix_drive_token_expires',
    'vienix_drive_profile',
    'vienix_drive_connected',
    'vienix_drive_connected_email',
    'vienix_drive_folder_id',
    'vienix_drive_last_sync',
    'vienix_drive_pending_sync',
    'vienix_drive_last_manifest_hash',
    'vienix_drive_last_manifest_md5',
    'vienix_google_client_id',
    'vienix_pre_pull_backup',
    'vienix_idb_migrated_v1'
  ]);

  // Fast UTF-8 MD5 (RFC 1321) matching Google Drive API md5Checksum for diff-skipping unchanged files
  function md5Utf8(str) {
    const bytes = (typeof TextEncoder !== 'undefined')
      ? new TextEncoder().encode(str || '')
      : (function (s) {
          const utf8 = unescape(encodeURIComponent(s));
          const arr = new Uint8Array(utf8.length);
          for (let i = 0; i < utf8.length; i++) arr[i] = utf8.charCodeAt(i);
          return arr;
        })(str || '');

    const origLen = bytes.length;
    const withOne = origLen + 1;
    const mod = withOne % 64;
    const padLen = mod <= 56 ? (56 - mod) : (64 - mod + 56);
    const totalLen = withOne + padLen + 8;
    const buf = new Uint8Array(totalLen);
    buf.set(bytes);
    buf[origLen] = 0x80;

    const bitLenLow = (origLen << 3) >>> 0;
    const bitLenHigh = (origLen >>> 29) >>> 0;
    const dv = new DataView(buf.buffer);
    dv.setUint32(totalLen - 8, bitLenLow, true);
    dv.setUint32(totalLen - 4, bitLenHigh, true);

    const s = [
      7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
    ];
    const K = new Uint32Array(64);
    for (let i = 0; i < 64; i++) {
      K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
    }

    let a0 = 0x67452301 >>> 0;
    let b0 = 0xefcdab89 >>> 0;
    let c0 = 0x98badcfe >>> 0;
    let d0 = 0x10325476 >>> 0;

    for (let offset = 0; offset < totalLen; offset += 64) {
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) {
          F = (B & C) | ((~B) & D);
          g = i;
        } else if (i < 32) {
          F = (D & B) | ((~D) & C);
          g = (5 * i + 1) % 16;
        } else if (i < 48) {
          F = B ^ C ^ D;
          g = (3 * i + 5) % 16;
        } else {
          F = C ^ (B | (~D));
          g = (7 * i) % 16;
        }
        const M = dv.getUint32(offset + g * 4, true);
        F = (F + A + K[i] + M) >>> 0;
        A = D;
        D = C;
        C = B;
        B = (B + ((F << s[i]) | (F >>> (32 - s[i])))) >>> 0;
      }
      a0 = (a0 + A) >>> 0;
      b0 = (b0 + B) >>> 0;
      c0 = (c0 + C) >>> 0;
      d0 = (d0 + D) >>> 0;
    }

    const toHex = (n) => {
      let out = '';
      for (let j = 0; j < 4; j++) {
        out += ((n >>> (j * 8)) & 0xff).toString(16).padStart(2, '0');
      }
      return out;
    };
    return toHex(a0) + toHex(b0) + toHex(c0) + toHex(d0);
  }

  function isTransientNetworkError(err) {
    if (!err) return false;
    if (err.name === 'AbortError' || err instanceof TypeError) return true;
    const msg = String(err.message || '').toLowerCase();
    return msg.includes('failed to fetch') ||
      msg.includes('networkerror') ||
      msg.includes('network error') ||
      msg.includes('load failed') ||
      msg.includes('err_network') ||
      msg.includes('timeout');
  }

  function waitForVisibleAndOnline(maxWaitMs = 180000) {
    return new Promise((resolve) => {
      const isReadyNow = () =>
        (typeof document === 'undefined' || document.visibilityState !== 'hidden') &&
        (typeof navigator === 'undefined' || navigator.onLine !== false);
      if (isReadyNow()) return resolve(true);

      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onCheck);
        if (typeof window !== 'undefined') {
          window.removeEventListener('online', onCheck);
          window.removeEventListener('focus', onCheck);
        }
        resolve(ok);
      };
      const onCheck = () => {
        if (isReadyNow()) done(true);
      };
      const timer = setTimeout(() => done(false), maxWaitMs);
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onCheck);
      if (typeof window !== 'undefined') {
        window.addEventListener('online', onCheck);
        window.addEventListener('focus', onCheck);
      }
    });
  }

  async function runWithConcurrency(items, limit, worker) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const results = new Array(items.length);
    let idx = 0;
    const poolSize = Math.max(1, Math.min(limit, items.length));
    const runners = Array.from({ length: poolSize }, async () => {
      while (idx < items.length) {
        const myIdx = idx++;
        results[myIdx] = await worker(items[myIdx], myIdx);
      }
    });
    await Promise.all(runners);
    return results;
  }

  const VienixDrive = {
    accessToken: null,
    tokenExpiresAt: 0,
    userProfile: null,
    appFolderId: null,
    isSyncing: false,
    isAutoConnecting: false,
    lastSyncTime: null,
    lastSyncError: null,
    autoSyncEnabled: true,
    clientId: localStorage.getItem('vienix_google_client_id') || DEFAULT_CLIENT_ID,

    // ─────────────────────────────────────────────────────────────
    // 1. INITIALIZATION & SDK LOADER
    // ─────────────────────────────────────────────────────────────
    init: function () {
      const savedToken = localStorage.getItem('vienix_drive_token') || sessionStorage.getItem('vienix_drive_token');
      const savedExpiry = localStorage.getItem('vienix_drive_token_expires') || sessionStorage.getItem('vienix_drive_token_expires');
      const savedProfile = localStorage.getItem('vienix_drive_profile') || sessionStorage.getItem('vienix_drive_profile');
      const savedConnected = localStorage.getItem('vienix_drive_connected') === 'true';
      const savedFolder = localStorage.getItem('vienix_drive_folder_id');
      const savedLastSync = localStorage.getItem('vienix_drive_last_sync');

      if (savedFolder) this.appFolderId = savedFolder;
      if (savedLastSync) {
        const d = new Date(savedLastSync);
        if (!isNaN(d.getTime())) this.lastSyncTime = d;
      }

      if (savedProfile) {
        try { this.userProfile = JSON.parse(savedProfile); } catch (e) {}
      }

      const isTokenValid = savedToken && savedExpiry && Number(savedExpiry) > (Date.now() + 60000);

      if (isTokenValid) {
        this.accessToken = savedToken;
        this.tokenExpiresAt = Number(savedExpiry);
      } else if (savedConnected || this.userProfile) {
        // Connected previously, token expired/missing -> keep profile, ready for user-initiated reconnect
        this.accessToken = null;
        this.tokenExpiresAt = 0;
        this.isAutoConnecting = false;
      }

      const autoSyncSetting = localStorage.getItem('vienix_drive_auto_sync');
      this.autoSyncEnabled = autoSyncSetting !== 'false';

      // ── After a Smart-Merge pull: auto-push the merged workspace back to Drive
      if (sessionStorage.getItem('vienix_post_merge_push_needed')) {
        sessionStorage.removeItem('vienix_post_merge_push_needed');
        if (this.accessToken) {
          setTimeout(() => {
            if (window.showToast) window.showToast('🔀 جارٍ رفع البيانات المدمجة إلى السحابة تلقائياً... ☁️', 'info', 3500);
            this.syncAllToDrive({ force: true, interactive: false, manual: false });
          }, 2500);
        }
      }

      // ── Notify user that a pre-pull backup is still available in this session
      if (sessionStorage.getItem('vienix_pre_pull_backup')) {
        setTimeout(() => {
          if (window.showToast) {
            window.showToast('💾 نسخة احتياطية مؤقتة من بياناتك السابقة متاحة. يمكن تنزيلها من لوحة المزامنة.', 'info', 7000);
          }
        }, 1800);
      }

      this.loadGoogleSDK();
      this.bindLifecycleResume();
      this.updateUI();
    },

    bindLifecycleResume: function () {
      if (resumeListenersBound) return;
      resumeListenersBound = true;

      const tryResumePendingSync = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
        if (this.isSyncing) return;
        if (localStorage.getItem('vienix_drive_pending_sync') === 'true' && this.accessToken) {
          localStorage.removeItem('vienix_drive_pending_sync');
          setTimeout(() => {
            if (!this.isSyncing && document.visibilityState !== 'hidden' && navigator.onLine !== false) {
              this.syncAllToDrive({ force: true, interactive: false, manual: false });
            }
          }, 800);
        }
      };

      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') tryResumePendingSync();
        });
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('online', tryResumePendingSync);
        window.addEventListener('focus', tryResumePendingSync);
      }
    },

    loadGoogleSDK: function () {
      if (window.google && window.google.accounts) {
        this.initTokenClient();
        return;
      }

      if (!document.querySelector(`script[src="${GIS_SDK_URL}"]`)) {
        const script = document.createElement('script');
        script.src = GIS_SDK_URL;
        script.async = true;
        script.defer = true;
        script.onload = () => {
          this.initTokenClient();
        };
        document.head.appendChild(script);
      }
    },

    initTokenClient: function () {
      if (!window.google || !window.google.accounts || !this.clientId) return;

      try {
        tokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: this.clientId,
          scope: DRIVE_SCOPE,
          callback: async (tokenResponse) => {
            clearTimeout(tokenRequestTimer);
            if (tokenResponse && tokenResponse.access_token) {
              this.accessToken = tokenResponse.access_token;
              this.tokenExpiresAt = Date.now() + (Number(tokenResponse.expires_in) || 3600) * 1000;
              this.lastSyncError = null;
              this.isAutoConnecting = false;

              // Save permanently to localStorage
              localStorage.setItem('vienix_drive_token', this.accessToken);
              localStorage.setItem('vienix_drive_token_expires', String(this.tokenExpiresAt));
              localStorage.setItem('vienix_drive_connected', 'true');
              sessionStorage.setItem('vienix_drive_token', this.accessToken);
              sessionStorage.setItem('vienix_drive_token_expires', String(this.tokenExpiresAt));

              // Resolve pending token request promises
              const resolvers = tokenRequestResolvers.slice();
              tokenRequestResolvers = [];
              resolvers.forEach(r => r.resolve(this.accessToken));

              // Fetch user profile and ensure app folder
              await this.fetchUserProfile();
              await this.ensureAppFolder();
              this.updateUI();
            } else {
              this.isAutoConnecting = false;
              const errMsg = (tokenResponse && tokenResponse.error_description) || (tokenResponse && tokenResponse.error) || 'تعذر الحصول على إذن الاتصال من Google';
              const resolvers = tokenRequestResolvers.slice();
              tokenRequestResolvers = [];
              resolvers.forEach(r => r.reject(new Error(errMsg)));
              this.updateUI();
            }
          },
          error_callback: (err) => {
            clearTimeout(tokenRequestTimer);
            this.isAutoConnecting = false;
            const errMsg = (err && (err.message || err.type)) || 'تم إلغاء نافذة تسجيل الدخول إلى Google';
            const resolvers = tokenRequestResolvers.slice();
            tokenRequestResolvers = [];
            resolvers.forEach(r => r.reject(new Error(errMsg)));
            this.updateUI();
          }
        });

        // DO NOT trigger requestAccessToken() automatically on startup!
        // On mobile/Android browsers, unprompted token requests force a Chrome Custom Tab with 'about:blank'
        // Instead, the UI indicates ready-to-sync state, and the user taps the cloud button when ready.
        this.updateUI();
      } catch (err) {
        console.warn('[VienixDrive] Failed to init GIS token client:', err);
      }
    },

    setClientId: function (newId) {
      this.clientId = (newId || '').trim();
      localStorage.setItem('vienix_google_client_id', this.clientId);
      this.initTokenClient();
      this.updateUI();
    },

    // ─────────────────────────────────────────────────────────────
    // 2. AUTHENTICATION & TOKEN REFRESH
    // ─────────────────────────────────────────────────────────────
    silentAutoConnect: async function () {
      if (this.accessToken && Date.now() < (this.tokenExpiresAt - 60000)) return;
      if (localStorage.getItem('vienix_drive_connected') !== 'true') return;
      if (!tokenClient) return;

      console.log('[VienixDrive] Attempting silent background reconnect for existing user...');
      this.isAutoConnecting = true;
      this.updateUI();

      try {
        await this.requestToken(false);
        console.log('[VienixDrive] Silent auto-connect succeeded! ✓');
        this.isAutoConnecting = false;
        this.lastSyncError = null;
        this.updateUI();

        // If post-merge push was waiting for connection
        if (sessionStorage.getItem('vienix_post_merge_push_needed')) {
          sessionStorage.removeItem('vienix_post_merge_push_needed');
          setTimeout(() => {
            if (window.showToast) window.showToast('🔀 جارٍ رفع البيانات المدمجة إلى السحابة تلقائياً... ☁️', 'info', 3500);
            this.syncAllToDrive({ force: true, interactive: false, manual: false });
          }, 2000);
        }
      } catch (err) {
        console.log('[VienixDrive] Silent auto-connect postponed (will refresh on user action):', err && err.message);
        this.isAutoConnecting = false;
        this.updateUI();
      }
    },

    requestToken: function (interactive = false, sdkWaitAttempt = 0) {
      return new Promise((resolve, reject) => {
        if (!window.google || !window.google.accounts) {
          if (sdkWaitAttempt >= 12) {
            return reject(new Error('تعذر تحميل خدمة Google للمصادقة. تحقق من الاتصال بالإنترنت.'));
          }
          this.loadGoogleSDK();
          setTimeout(() => {
            this.requestToken(interactive, sdkWaitAttempt + 1).then(resolve).catch(reject);
          }, 500);
          return;
        }

        if (!tokenClient) {
          this.initTokenClient();
        }

        if (!tokenClient) {
          return reject(new Error('تعذر تحميل واجهة Google Identity Services'));
        }

        tokenRequestResolvers.push({ resolve, reject });

        clearTimeout(tokenRequestTimer);
        tokenRequestTimer = setTimeout(() => {
          const idx = tokenRequestResolvers.findIndex(r => r.resolve === resolve);
          if (idx !== -1) {
            tokenRequestResolvers.splice(idx, 1);
            reject(new Error('انتهت مهلة انتظار استجابة تسجيل الدخول إلى Google'));
          }
        }, interactive ? 45000 : 12000);

        const email = (this.userProfile && this.userProfile.email) || localStorage.getItem('vienix_drive_connected_email');
        const reqConfig = {};

        if (interactive) {
          // Interactive login / switch: ALWAYS force Google Account Chooser
          // NEVER pass hint so Google doesn't lock to previous account!
          reqConfig.prompt = 'select_account';
        } else {
          // Silent background refresh for existing active connection
          reqConfig.prompt = '';
          if (email) {
            reqConfig.hint = email;
          }
        }

        try {
          tokenClient.requestAccessToken(reqConfig);
        } catch (e) {
          tokenRequestResolvers = tokenRequestResolvers.filter(r => r.resolve !== resolve);
          reject(e);
        }
      });
    },

    ensureValidToken: async function (interactive = false) {
      // 1. If in-memory token is valid (more than 60 seconds left)
      if (this.accessToken && Date.now() < (this.tokenExpiresAt - 60000)) {
        return this.accessToken;
      }

      // 2. Check localStorage in case another tab or background call refreshed it
      const storedToken = localStorage.getItem('vienix_drive_token');
      const storedExpiry = localStorage.getItem('vienix_drive_token_expires');
      if (storedToken && storedExpiry && Number(storedExpiry) > (Date.now() + 60000)) {
        this.accessToken = storedToken;
        this.tokenExpiresAt = Number(storedExpiry);
        return this.accessToken;
      }

      // 3. Token missing or expired -> attempt silent refresh first (or interactive if requested)
      try {
        return await this.requestToken(interactive);
      } catch (err) {
        if (interactive) throw err;
        this.accessToken = null;
        this.updateUI();
        throw new Error('انتهت جلسة تسجيل الدخول إلى Google Drive. انقر على زر السحابة لإعادة الاتصال.');
      }
    },

    reconnect: async function () {
      try {
        if (window.showToast) window.showToast('جارٍ استعادة الاتصال بـ Google Drive...', 'info', 1500);
        await this.ensureValidToken(false);
        await this.smartSync();
      } catch (err) {
        // If silent refresh failed, prompt interactively
        try {
          await this.requestToken(true);
          await this.smartSync();
        } catch (interactiveErr) {
          alert('تعذر تنشيط الاتصال بـ Google Drive: ' + interactiveErr.message);
        }
      }
    },

    connect: async function () {
      try {
        await this.requestToken(true);
        if (window.showToast) {
          window.showToast('تم الاتصال بـ Google Drive بنجاح ☁️✓', 'success', 2000);
        }

        // Smart workspace check on connection
        const isLocalEmpty = this.isLocalWorkspaceEmpty();
        const inventory = await this.getFolderInventory();

        if (isLocalEmpty && inventory && inventory.hasRemoteData) {
          if (window.VienixStorage && typeof window.VienixStorage.showCustomModal === 'function') {
            window.VienixStorage.showCustomModal({
              title: 'تم العثور على ملفاتك في Google Drive! ☁️📥',
              icon: '📥',
              content: `<p style="color:var(--text-secondary);">أهلاً بك <strong>${this.userProfile ? this.userProfile.name : ''}</strong>!<br>تم ربط حسابك، ووجدنا ملفاتك وحجراتك السابقة في مجلد <strong>Vienix Notes</strong> على Google Drive.<br><br>هل ترغب في <strong>استيراد وتنزيل ملفاتك</strong> إلى هذا الجهاز الآن؟</p>`,
              confirmText: 'نعم، استيراد ملفاتي الآن',
              cancelText: 'تخطي والبدء بصفحة فارغة',
              onConfirm: () => { this.pullFromDrive({ force: true, interactive: false }); }
            });
          } else {
            if (confirm('تم العثور على ملفاتك في Google Drive. هل ترغب في استيرادها وتنزيلها الآن؟')) {
              this.pullFromDrive({ force: true, interactive: false });
            }
          }
        } else if (!isLocalEmpty && (!inventory || !inventory.hasRemoteData)) {
          if (window.VienixStorage && typeof window.VienixStorage.showCustomModal === 'function') {
            window.VienixStorage.showCustomModal({
              title: 'تم الاتصال بـ Google Drive بنجاح! ☁️',
              icon: '✅',
              content: `<p style="color:var(--text-secondary);">أهلاً بك <strong>${this.userProfile ? this.userProfile.name : ''}</strong>! تم ربط حسابك السحابي، وأصبح بإمكانك مزامنة نصوصك وحجراتك مع مجلد <strong>Vienix Notes</strong> على Google Drive بأمان تام.</p>`,
              confirmText: 'ابدأ المزامنة الآن',
              onConfirm: () => { this.syncAllToDrive({ force: true, interactive: false, manual: true }); }
            });
          }
        } else if (!isLocalEmpty && inventory && inventory.hasRemoteData) {
          // Both local and cloud have data — offer the user the diff preview
          if (window.VienixStorage && typeof window.VienixStorage.showCustomModal === 'function') {
            window.VienixStorage.showCustomModal({
              title: 'يوجد ملفات على جهازك وعلى السحابة! 📱☁️',
              icon: '🔀',
              content: '<p style="color:var(--text-secondary);">' +
                'أهلاً بك <strong>' + (this.userProfile ? this.userProfile.name : '') + '</strong>!<br>' +
                'وجدنا ملفات على <strong>هذا الجهاز</strong> وأيضاً على <strong>Google Drive</strong>.<br><br>' +
                'اختر الإجراء المناسب:</p>',
              confirmText: '📥 استيراد من السحابة (مع مقارنة بصرية)',
              cancelText: '☁️ رفع ملفات الجهاز إلى السحابة',
              onConfirm: () => { this.pullFromDrive({ force: false, interactive: false }); },
              onCancel: () => { this.syncAllToDrive({ force: true, interactive: false, manual: true }); }
            });
          }
        }
      } catch (err) {
        alert('تعذر ربط Google Drive: ' + err.message);
      }
    },

    handleCloudBtnClick: function () {
      if (!this.accessToken) {
        if (this.userProfile || localStorage.getItem('vienix_drive_connected') === 'true') {
          this.reconnect();
        } else {
          this.connect();
        }
      } else {
        this.smartSync();
      }
    },

    disconnect: function (silent = false) {
      if (this.accessToken && window.google && window.google.accounts) {
        try {
          window.google.accounts.oauth2.revoke(this.accessToken, () => {
            console.log('[VienixDrive] Access token revoked.');
          });
        } catch (e) {}
      }

      this.accessToken = null;
      this.tokenExpiresAt = 0;
      this.userProfile = null;
      this.appFolderId = null;
      this.lastSyncError = null;
      this.isAutoConnecting = false;
      tokenClient = null; // Reset GIS client instance for clean multi-account switching

      if (autoSyncDebounceTimer) {
        clearTimeout(autoSyncDebounceTimer);
        autoSyncDebounceTimer = null;
      }
      queuedSyncOptions = null;

      localStorage.removeItem('vienix_drive_token');
      localStorage.removeItem('vienix_drive_token_expires');
      localStorage.removeItem('vienix_drive_profile');
      localStorage.removeItem('vienix_drive_connected');
      localStorage.removeItem('vienix_drive_connected_email');
      localStorage.removeItem('vienix_drive_folder_id');
      localStorage.removeItem('vienix_drive_last_sync');
      localStorage.removeItem('vienix_drive_pending_sync');
      localStorage.removeItem('vienix_drive_last_manifest_hash');
      localStorage.removeItem('vienix_drive_last_manifest_md5');
      sessionStorage.removeItem('vienix_drive_token');
      sessionStorage.removeItem('vienix_drive_token_expires');
      sessionStorage.removeItem('vienix_drive_profile');

      this.updateUI();

      if (!silent && window.VienixStorage && typeof window.VienixStorage.showCustomModal === 'function') {
        window.VienixStorage.showCustomModal({
          title: 'تم تسجيل الخروج وفصل Google Drive',
          icon: '👋',
          content: '<p style="color:var(--text-secondary);">تم إلغاء الاتصال بالسحابة بنجاح. يمكنك الآن تسجيل الدخول بأي حساب Google آخر متى شئت، وتبقى جميع بياناتك مخزنة محلياً على جهازك بأمان.</p>',
          confirmText: 'حسناً'
        });
      }
    },

    switchAccount: async function () {
      this.disconnect(true);
      await this.connect();
    },

    fetchUserProfile: async function () {
      if (!this.accessToken) return;
      try {
        const res = await this.driveFetch('https://www.googleapis.com/drive/v3/about?fields=user');
        const data = await res.json();
        if (data && data.user) {
          this.userProfile = {
            name: data.user.displayName || 'مستخدم Google Drive',
            email: data.user.emailAddress || '',
            picture: data.user.photoLink || ''
          };
          localStorage.setItem('vienix_drive_profile', JSON.stringify(this.userProfile));
          sessionStorage.setItem('vienix_drive_profile', JSON.stringify(this.userProfile));
          if (this.userProfile.email) {
            localStorage.setItem('vienix_drive_connected_email', this.userProfile.email);
          }
        }
      } catch (err) {
        console.warn('[VienixDrive] Failed to fetch user profile:', err);
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 3. SECURE DRIVE API FETCH WRAPPER (WITH TIMEOUT & RETRY)
    // ─────────────────────────────────────────────────────────────
    driveFetch: async function (url, options = {}, isRetry = false, retryAttempt = 0) {
      const token = await this.ensureValidToken(false);
      const {
        timeoutMs = (url.includes('/upload/drive/v3/') ? 45000 : 25000),
        _allowBackgroundResume = true,
        ...fetchOptions
      } = options;
      const headers = Object.assign({}, fetchOptions.headers || {}, {
        Authorization: `Bearer ${token}`
      });

      const controller = (typeof AbortController !== 'undefined' && !fetchOptions.signal) ? new AbortController() : null;
      const timeoutTimer = controller ? setTimeout(() => {
        try { controller.abort(); } catch (_) {}
      }, timeoutMs) : null;

      let res;
      try {
        res = await fetch(url, Object.assign({}, fetchOptions, {
          headers,
          signal: fetchOptions.signal || (controller ? controller.signal : undefined)
        }));
      } catch (netErr) {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (isTransientNetworkError(netErr)) {
          const isScreenHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
          const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

          // If mobile screen locked mid-request, wait silently for unlock & network recovery instead of failing immediately
          if ((isScreenHidden || isOffline) && _allowBackgroundResume) {
            if (isScreenHidden) {
              const recovered = await waitForVisibleAndOnline(180000);
              if (recovered) {
                return await this.driveFetch(url, options, isRetry, retryAttempt + 1);
              }
            }
          }

          if (retryAttempt < 2 && !isScreenHidden && !isOffline) {
            await new Promise(r => setTimeout(r, 800 * (retryAttempt + 1)));
            return await this.driveFetch(url, options, isRetry, retryAttempt + 1);
          }

          const friendlyErr = new Error(
            isOffline
              ? 'انقطع الاتصال بالإنترنت أثناء المزامنة (Failed to fetch)'
              : isScreenHidden
                ? 'توقف الاتصال مؤقتاً بسبب إغلاق شاشة الهاتف'
                : 'تعذر الاتصال بخادم Google Drive (Failed to fetch)'
          );
          friendlyErr.isNetworkError = true;
          friendlyErr.isBackgroundSuspend = isScreenHidden;
          throw friendlyErr;
        }
        throw netErr;
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
      }

      if (res.status === 401 && !isRetry) {
        console.warn('[VienixDrive] 401 Unauthorized from Drive API. Attempting silent token renewal...');
        this.accessToken = null;
        sessionStorage.removeItem('vienix_drive_token');
        localStorage.removeItem('vienix_drive_token');
        try {
          await this.ensureValidToken(false);
          return await this.driveFetch(url, options, true, retryAttempt);
        } catch (refreshErr) {
          this.lastSyncError = 'انتهت جلسة Google Drive. انقر على زر السحابة لإعادة الاتصال.';
          this.updateUI();
          throw new Error('انتهت جلسة تسجيل الدخول إلى Google Drive (401). يرجى النقر على زر السحابة لإعادة الاتصال.');
        }
      }

      if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && retryAttempt < 2) {
        const delayMs = 900 * (retryAttempt + 1);
        await new Promise(r => setTimeout(r, delayMs));
        return await this.driveFetch(url, options, isRetry, retryAttempt + 1);
      }

      if (!res.ok) {
        let errorDetail = '';
        try {
          const errJson = await res.json();
          if (errJson && errJson.error && errJson.error.message) {
            errorDetail = errJson.error.message;
          }
        } catch (e) {}
        throw new Error(errorDetail || `Google Drive API error (HTTP ${res.status})`);
      }

      return res;
    },

    // ─────────────────────────────────────────────────────────────
    // 4. DRIVE FOLDER & INVENTORY MANAGEMENT
    // ─────────────────────────────────────────────────────────────
    ensureAppFolder: async function (fetchOpts = {}) {
      if (this.appFolderId) {
        try {
          const res = await this.driveFetch(`https://www.googleapis.com/drive/v3/files/${this.appFolderId}?fields=id,name,trashed`, fetchOpts);
          const data = await res.json();
          if (!data.trashed) return this.appFolderId;
        } catch (e) {
          if (e && (e.isNetworkError || e.isBackgroundSuspend)) throw e;
          this.appFolderId = null;
          localStorage.removeItem('vienix_drive_folder_id');
        }
      }

      // Search for canonical folder by name (oldest created first so stray duplicates never swap targets)
      try {
        const q = `name='${DRIVE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
        const searchRes = await this.driveFetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&orderBy=createdTime&fields=files(id,name)`, fetchOpts);
        const searchData = await searchRes.json();

        if (searchData.files && searchData.files.length > 0) {
          this.appFolderId = searchData.files[0].id;
          localStorage.setItem('vienix_drive_folder_id', this.appFolderId);
          return this.appFolderId;
        }

        // Create folder if not found
        const createRes = await this.driveFetch('https://www.googleapis.com/drive/v3/files', Object.assign({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: DRIVE_FOLDER_NAME,
            mimeType: 'application/vnd.google-apps.folder',
            description: 'Vienix Markdown Editor Workspace Sync Folder'
          })
        }, fetchOpts));
        const folderData = await createRes.json();
        this.appFolderId = folderData.id;
        localStorage.setItem('vienix_drive_folder_id', this.appFolderId);
        return this.appFolderId;
      } catch (err) {
        console.error('[VienixDrive] Error ensuring app folder:', err);
        throw err;
      }
    },

    _readAuthoritativeKey: function (key) {
      if (
        window.VienixIDB &&
        window.VienixIDB.memoryCache &&
        window.VienixIDB.memoryCache[key] !== undefined &&
        window.VienixIDB.memoryCache[key] !== null
      ) {
        return window.VienixIDB.memoryCache[key];
      }
      try {
        return localStorage.getItem(key);
      } catch (e) {
        return null;
      }
    },

    _sanitizeDriveName: function (name, fallback = 'Untitled') {
      const cleaned = String(name || '')
        .replace(/[/\\?%*:|"<>]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
      return cleaned || fallback;
    },

    _getDriveTargetFolders: function () {
      const parseJson = (raw, fallback) => {
        if (!raw) return fallback;
        try {
          return typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch (e) {
          return fallback;
        }
      };
      const overrides = parseJson(this._readAuthoritativeKey('vienix_folder_name_overrides'), {}) || {};
      const deletedDefaults = parseJson(this._readAuthoritativeKey('vienix_deleted_default_folders'), []) || [];
      const customFolders = parseJson(this._readAuthoritativeKey('vienix_custom_folders'), []) || [];
      const savedSpaces = parseJson(this._readAuthoritativeKey('vienix_explorer_spaces'), []) || [];
      let activeSpaceId = String(this._readAuthoritativeKey('vienix_active_space') || 'main').trim() || 'main';

      const spacesList = [{ id: 'main', name: 'الرئيسي', isDefault: true }];
      if (Array.isArray(savedSpaces)) {
        savedSpaces.forEach(s => {
          if (s && s.id && s.id !== 'main' && s.name) {
            spacesList.push({ id: String(s.id), name: String(s.name), isDefault: false });
          }
        });
      }
      const knownSpaceIds = new Set(spacesList.map(s => s.id));
      if (!knownSpaceIds.has(activeSpaceId)) activeSpaceId = 'main';

      // Ensure sibling Space names in Drive root never collide even if two spaces share a name
      const usedSpaceNames = new Set();
      spacesList.forEach(sp => {
        let baseName = this._sanitizeDriveName(sp.name, sp.id);
        if (usedSpaceNames.has(baseName)) {
          baseName = `${baseName} (${sp.id.slice(-4)})`;
        }
        usedSpaceNames.add(baseName);
        sp.driveName = baseName;
      });

      const ROLE_TITLES = {
        book: 'المجلد الرئيسي',
        drafts: 'المسودات والأفكار السريعة',
        archive: 'الأرشيف والمفرغات'
      };
      const ALL_ROLES = ['book', 'drafts', 'archive'];

      const ordered = [];
      const safeCustomList = Array.isArray(customFolders) ? customFolders.filter(cf => cf && cf.key) : [];

      spacesList.forEach(sp => {
        const spaceRootKey = 'space_root::' + sp.id;
        ordered.push({
          key: spaceRootKey,
          legacyKey: null,
          name: sp.driveName,
          parent: null,
          driveParentKey: null,
          folderType: 'space',
          spaceId: sp.id,
          role: '',
          isDefault: true
        });

        const isActiveSpace = sp.id === activeSpaceId;
        const spaceCustom = safeCustomList.filter(cf => {
          const cfSpace = (cf.spaceId && knownSpaceIds.has(String(cf.spaceId))) ? String(cf.spaceId) : 'main';
          return cfSpace === sp.id;
        });

        let spaceOverrides = overrides;
        let spaceDeleted = Array.isArray(deletedDefaults) ? deletedDefaults : [];
        let snap = null;
        if (!isActiveSpace) {
          snap = parseJson(this._readAuthoritativeKey('vienix_space_chambers_' + sp.id), null);
          spaceOverrides = (snap && snap.defaultOverrides && typeof snap.defaultOverrides === 'object') ? snap.defaultOverrides : {};
          spaceDeleted = (snap && Array.isArray(snap.deletedDefaultFolders)) ? snap.deletedDefaultFolders : [];
        }

        // Determine which default role folders should appear under this Space in Drive
        const neededRoles = new Set();
        if (isActiveSpace) {
          ALL_ROLES.forEach(r => {
            if (!spaceDeleted.includes(r)) neededRoles.add(r);
          });
        } else {
          if (snap && snap.chambers) {
            for (let ch = 1; ch <= 7; ch++) {
              if (typeof snap.chambers[ch] === 'string' && snap.chambers[ch].trim().length > 0) {
                neededRoles.add('book');
                break;
              }
            }
          }
          if (snap && snap.defaultFiles) {
            ALL_ROLES.forEach(r => {
              const arr = snap.defaultFiles[r];
              if (Array.isArray(arr) && arr.some(f => f && f.content && f.content.trim().length > 0)) {
                neededRoles.add(r);
              }
            });
          }
          spaceCustom.forEach(cf => {
            if (ALL_ROLES.includes(cf.parent)) neededRoles.add(cf.parent);
          });
        }

        ALL_ROLES.forEach(role => {
          if (neededRoles.has(role) && !spaceDeleted.includes(role)) {
            ordered.push({
              key: `space_role::${sp.id}::${role}`,
              legacyKey: isActiveSpace ? role : null,
              name: spaceOverrides[role] || ROLE_TITLES[role],
              parent: spaceRootKey,
              driveParentKey: spaceRootKey,
              folderType: 'default',
              spaceId: sp.id,
              role,
              isDefault: true
            });
          }
        });

        // Topological sort custom folders strictly within this Space (cycle-safe, preserves arbitrary nesting)
        const byKey = new Map();
        spaceCustom.forEach(cf => {
          byKey.set(cf.key, {
            key: cf.key,
            legacyKey: null,
            name: overrides[cf.key] || cf.name || cf.key,
            rawParent: cf.parent || null,
            spaceId: sp.id,
            folderType: 'custom',
            role: '',
            isDefault: false
          });
        });

        const visited = new Set();
        const visit = (folder, stack = new Set()) => {
          if (!folder || visited.has(folder.key)) return;
          let resolvedParentKey = spaceRootKey;
          if (folder.rawParent) {
            if (ALL_ROLES.includes(folder.rawParent)) {
              resolvedParentKey = neededRoles.has(folder.rawParent) && !spaceDeleted.includes(folder.rawParent)
                ? `space_role::${sp.id}::${folder.rawParent}`
                : spaceRootKey;
            } else if (byKey.has(folder.rawParent)) {
              if (stack.has(folder.key)) {
                resolvedParentKey = spaceRootKey;
              } else {
                stack.add(folder.key);
                visit(byKey.get(folder.rawParent), stack);
                stack.delete(folder.key);
                resolvedParentKey = folder.rawParent;
              }
            }
          }
          if (!visited.has(folder.key)) {
            visited.add(folder.key);
            ordered.push({
              key: folder.key,
              legacyKey: null,
              name: folder.name,
              parent: resolvedParentKey,
              driveParentKey: resolvedParentKey,
              folderType: 'custom',
              spaceId: sp.id,
              role: '',
              isDefault: false
            });
          }
        };

        byKey.forEach(f => visit(f));
      });

      return ordered;
    },

    getFolderInventory: async function (fetchOpts = {}) {
      const folderId = await this.ensureAppFolder(fetchOpts);
      if (!folderId) throw new Error('تعذر العثور على مجلد Vienix Notes على Google Drive');

      const q = 'trashed=false';
      const fields = 'nextPageToken,files(id,name,modifiedTime,size,mimeType,md5Checksum,parents,appProperties)';
      const rawFiles = [];
      let pageToken = '';

      do {
        const pageParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const res = await this.driveFetch(
          `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(fields)}&pageSize=500${pageParam}`,
          fetchOpts
        );
        const data = await res.json();
        if (Array.isArray(data.files)) rawFiles.push(...data.files);
        pageToken = data.nextPageToken || '';
      } while (pageToken);

      const hasParentsMetadata = rawFiles.some(f => Array.isArray(f.parents) && f.parents.length > 0);
      const itemById = new Map(rawFiles.map(f => [f.id, f]));

      const ancestorCache = new Map();
      const isInsideAppRoot = (item) => {
        if (!item || item.id === folderId) return false;
        if (!Array.isArray(item.parents) || item.parents.length === 0) {
          return !hasParentsMetadata;
        }
        if (ancestorCache.has(item.id)) return ancestorCache.get(item.id);
        const visiting = new Set();
        let queue = [...item.parents];
        let matched = false;
        while (queue.length > 0) {
          const pId = queue.shift();
          if (pId === folderId) {
            matched = true;
            break;
          }
          if (!pId || visiting.has(pId)) continue;
          visiting.add(pId);
          const pObj = itemById.get(pId);
          if (pObj && Array.isArray(pObj.parents)) {
            queue.push(...pObj.parents);
          }
        }
        ancestorCache.set(item.id, matched);
        return matched;
      };

      const files = rawFiles.filter(isInsideAppRoot);

      const FOLDER_MIME = 'application/vnd.google-apps.folder';
      const subfolders = [];
      const foldersById = new Map();

      files.forEach(f => {
        if (f.mimeType === FOLDER_MIME) {
          const props = f.appProperties || {};
          const parentDriveId = (Array.isArray(f.parents) && f.parents[0]) ? f.parents[0] : folderId;
          let inferredKey = props.vienixFolderKey || '';
          if (!inferredKey && parentDriveId === folderId) {
            if (f.name === 'المجلد الرئيسي') inferredKey = 'book';
            else if (f.name === 'المسودات والأفكار السريعة') inferredKey = 'drafts';
            else if (f.name === 'الأرشيف والمفرغات') inferredKey = 'archive';
          }
          if (!inferredKey) inferredKey = 'drive_' + f.id;
          const sfObj = {
            id: f.id,
            name: f.name,
            parentDriveId,
            folderKey: inferredKey,
            parentKey: props.vienixParentKey || '',
            folderType: props.vienixFolderType || '',
            spaceId: props.vienixSpaceId || '',
            role: props.vienixRole || '',
            modifiedTime: f.modifiedTime || '',
            appProperties: props,
            parents: f.parents || [folderId]
          };
          subfolders.push(sfObj);
          foldersById.set(f.id, sfObj);
        }
      });

      subfolders.forEach(sf => {
        if (!sf.parentKey && sf.parentDriveId && sf.parentDriveId !== folderId && foldersById.has(sf.parentDriveId)) {
          sf.parentKey = foldersById.get(sf.parentDriveId).folderKey;
        }
      });

      const manifestCandidates = files.filter(f => f.name === 'vienix_workspace_manifest.json' && f.mimeType !== FOLDER_MIME);
      manifestCandidates.sort((a, b) => new Date(b.modifiedTime || 0) - new Date(a.modifiedTime || 0));
      const manifestFile = manifestCandidates[0] || null;
      const duplicateManifestIds = manifestCandidates.slice(1).map(m => m.id);

      const chamberFiles = new Map();
      const allNoteFiles = [];
      let remoteTime = 0;

      if (manifestFile && manifestFile.modifiedTime) {
        remoteTime = new Date(manifestFile.modifiedTime).getTime();
      }

      files.forEach(f => {
        if (f.mimeType === FOLDER_MIME || f.name === 'vienix_workspace_manifest.json') return;
        const props = f.appProperties || {};
        const parentDriveId = (Array.isArray(f.parents) && f.parents[0]) ? f.parents[0] : folderId;
        const parentFolderObj = parentDriveId !== folderId ? foldersById.get(parentDriveId) : null;
        const folderKey = props.vienixFolderKey || (parentFolderObj ? parentFolderObj.folderKey : 'book');
        const isLegacyFlat = parentDriveId === folderId && !props.vienixFolderKey;

        let chNum = null;
        if (props.vienixNum && /^\d+$/.test(String(props.vienixNum))) {
          chNum = parseInt(props.vienixNum, 10);
        } else {
          const legacyMatch = f.name.match(/^Chamber_(\d+)(?:_(.*))?\.md$/i);
          if (legacyMatch) {
            chNum = parseInt(legacyMatch[1], 10);
          } else if (props.vienixChamber && /^\d+$/.test(String(props.vienixChamber))) {
            chNum = parseInt(props.vienixChamber, 10);
          }
        }

        const isMd = f.name.toLowerCase().endsWith('.md') || (f.mimeType && f.mimeType.includes('markdown')) || chNum !== null;
        if (!isMd) return;

        const enriched = Object.assign({}, f, {
          parentDriveId,
          folderKey,
          fileId: props.vienixFileId || '',
          scope: props.vienixScope || '',
          spaceId: props.vienixSpaceId || (parentFolderObj ? parentFolderObj.spaceId : ''),
          chNum,
          chamberNum: props.vienixChamber ? parseInt(props.vienixChamber, 10) : (isLegacyFlat && chNum <= 7 ? chNum : (folderKey === 'book' && chNum && chNum <= 7 && !props.vienixFileId ? chNum : null)),
          isLegacyFlat
        });
        allNoteFiles.push(enriched);

        if (chNum !== null && !isNaN(chNum)) {
          if (!chamberFiles.has(chNum)) chamberFiles.set(chNum, []);
          chamberFiles.get(chNum).push(enriched);
        }

        if (f.modifiedTime) {
          const mt = new Date(f.modifiedTime).getTime();
          if (mt > remoteTime) remoteTime = mt;
        }
      });

      const hasRemoteData = (manifestFile && Number(manifestFile.size || 0) > 20) || allNoteFiles.length > 0 || subfolders.length > 0;

      return {
        folderId,
        files,
        subfolders,
        foldersById,
        manifestFile,
        duplicateManifestIds,
        chamberFiles,
        allNoteFiles,
        remoteTime,
        hasRemoteData
      };
    },

    _ensureDriveSubfolder: async function (folderDef, parentDriveId, inventory, fetchOpts = {}) {
      const cleanName = this._sanitizeDriveName(folderDef.name, folderDef.key);
      const targetParent = parentDriveId || inventory.folderId;

      let existing = inventory.subfolders.find(sf => !sf._claimed && sf.folderKey === folderDef.key);
      if (!existing && folderDef.legacyKey) {
        existing = inventory.subfolders.find(sf => !sf._claimed && sf.folderKey === folderDef.legacyKey);
      }
      if (!existing) {
        existing = inventory.subfolders.find(sf =>
          !sf._claimed &&
          sf.name === cleanName &&
          (sf.parentDriveId === targetParent || (!sf.parentDriveId && targetParent === inventory.folderId))
        );
      }

      const desiredProps = {
        vienixFolderKey: String(folderDef.key),
        vienixParentKey: String(folderDef.driveParentKey || folderDef.parent || ''),
        vienixFolderType: String(folderDef.folderType || ''),
        vienixSpaceId: String(folderDef.spaceId || ''),
        vienixRole: String(folderDef.role || '')
      };

      if (existing) {
        existing._claimed = true;
        const needsRename = existing.name !== cleanName;
        const curParent = existing.parentDriveId || inventory.folderId;
        const needsMove = curParent !== targetParent;
        const needsProps = !existing.appProperties ||
          Object.keys(desiredProps).some(k => String(existing.appProperties[k] || '') !== String(desiredProps[k] || ''));

        if (needsRename || needsMove || needsProps) {
          let query = '';
          if (needsMove) {
            query = `?addParents=${encodeURIComponent(targetParent)}&removeParents=${encodeURIComponent(curParent)}`;
          }
          await this.driveFetch(`https://www.googleapis.com/drive/v3/files/${existing.id}${query}`, Object.assign({
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: cleanName, appProperties: desiredProps })
          }, fetchOpts));
          existing.name = cleanName;
          existing.parentDriveId = targetParent;
          existing.folderKey = folderDef.key;
          existing.folderType = desiredProps.vienixFolderType;
          existing.spaceId = desiredProps.vienixSpaceId;
          existing.role = desiredProps.vienixRole;
          existing.appProperties = desiredProps;
        }
        return existing.id;
      }

      const res = await this.driveFetch('https://www.googleapis.com/drive/v3/files', Object.assign({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: cleanName,
          mimeType: 'application/vnd.google-apps.folder',
          parents: [targetParent],
          appProperties: desiredProps
        })
      }, fetchOpts));
      const created = await res.json();
      const createdObj = {
        id: created.id,
        name: cleanName,
        parentDriveId: targetParent,
        folderKey: folderDef.key,
        parentKey: desiredProps.vienixParentKey,
        folderType: desiredProps.vienixFolderType,
        spaceId: desiredProps.vienixSpaceId,
        role: desiredProps.vienixRole,
        appProperties: desiredProps,
        parents: [targetParent],
        _claimed: true
      };
      inventory.subfolders.push(createdObj);
      if (inventory.foldersById) inventory.foldersById.set(created.id, createdObj);
      return created.id;
    },

    uploadOrUpdateDriveFile: async function (filename, content, mimeType, existingFileId, existingFilename = null, fetchOpts = {}, metaOpts = {}) {
      const targetParent = (metaOpts && metaOpts.parentId) ? metaOpts.parentId : this.appFolderId;
      const appProperties = (metaOpts && metaOpts.appProperties) ? metaOpts.appProperties : null;
      const existingParentIds = (metaOpts && Array.isArray(metaOpts.existingParentIds)) ? metaOpts.existingParentIds : null;
      const existingAppProperties = (metaOpts && metaOpts.existingAppProperties) ? metaOpts.existingAppProperties : null;
      const mediaUnchanged = !!(metaOpts && metaOpts.mediaUnchanged);

      if (existingFileId) {
        // 1. Update file media content ONLY when bytes actually changed
        if (!mediaUnchanged) {
          await this.driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${existingFileId}?uploadType=media`, Object.assign({
            method: 'PATCH',
            headers: {
              'Content-Type': mimeType
            },
            body: content
          }, fetchOpts));
        }

        // 2. Rename / move / update appProperties ONLY if metadata actually changed
        const needsRename = !existingFilename || existingFilename !== filename;
        const needsMove = !!(
          targetParent &&
          existingParentIds &&
          (existingParentIds.length !== 1 || existingParentIds[0] !== targetParent)
        );
        const needsProps = !!(
          appProperties &&
          (!existingAppProperties || Object.keys(appProperties).some(k => String(appProperties[k]) !== String(existingAppProperties[k] || '')))
        );

        if (needsRename || needsMove || needsProps) {
          let query = '';
          if (needsMove) {
            const toRemove = existingParentIds.filter(p => p && p !== targetParent);
            const params = [];
            if (!existingParentIds.includes(targetParent)) params.push(`addParents=${encodeURIComponent(targetParent)}`);
            if (toRemove.length > 0) params.push(`removeParents=${encodeURIComponent(toRemove.join(','))}`);
            if (params.length > 0) query = '?' + params.join('&');
          }
          const patchBody = { name: filename };
          if (appProperties) patchBody.appProperties = appProperties;

          await this.driveFetch(`https://www.googleapis.com/drive/v3/files/${existingFileId}${query}`, Object.assign({
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(patchBody)
          }, fetchOpts));
        }

        return { id: existingFileId, name: filename, parents: [targetParent], updated: true };
      } else {
        // Multipart POST to create file with metadata inside target Drive folder
        const boundary = '-------314159265358979323846';
        const metadata = {
          name: filename,
          parents: [targetParent]
        };
        if (appProperties) metadata.appProperties = appProperties;

        const multipartBody =
          '--' + boundary + '\r\n' +
          'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
          JSON.stringify(metadata) + '\r\n' +
          '--' + boundary + '\r\n' +
          'Content-Type: ' + mimeType + '\r\n\r\n' +
          content + '\r\n' +
          '--' + boundary + '--';

        const res = await this.driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', Object.assign({
          method: 'POST',
          headers: {
            'Content-Type': `multipart/related; boundary=${boundary}`
          },
          body: multipartBody
        }, fetchOpts));
        return await res.json();
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 5. PUSH TO DRIVE (FULL WORKSPACE MIRRORING INTO DRIVE FOLDERS)
    // ─────────────────────────────────────────────────────────────
    syncAllToDrive: async function (options = {}) {
      if (this.isSyncing) {
        if (options.interactive || options.manual || !queuedSyncOptions) {
          queuedSyncOptions = Object.assign({}, options);
        }
        localStorage.setItem('vienix_drive_pending_sync', 'true');
        return;
      }
      const isManual = options.interactive === true || options.manual === true;
      const fetchOpts = { _allowBackgroundResume: isManual };

      if (!isManual && ((typeof document !== 'undefined' && document.visibilityState === 'hidden') || (typeof navigator !== 'undefined' && navigator.onLine === false))) {
        localStorage.setItem('vienix_drive_pending_sync', 'true');
        return;
      }

      this.isSyncing = true;
      this.updateUI();

      try {
        if (window.VienixIDB && typeof window.VienixIDB.openDB === 'function') {
          try { await window.VienixIDB.openDB(); } catch (_) {}
        }

        await this.ensureValidToken(options.interactive || false);

        console.log('[VienixDrive] Starting workspace sync to Google Drive...');
        const inventory = await this.getFolderInventory(fetchOpts);
        let syncedChambers = 0;
        let skippedUnchanged = 0;

        // 1. Ensure Google Drive Spaces & hierarchical folders mirror local Explorer hierarchy (topological order)
        const targetFolders = this._getDriveTargetFolders();
        const driveFolderIdMap = {};
        const folderSpaceByKey = new Map();
        const activeSpaceId = String(this._readAuthoritativeKey('vienix_active_space') || 'main').trim() || 'main';

        for (const folderDef of targetFolders) {
          const parentKey = folderDef.driveParentKey || folderDef.parent;
          const parentDriveId = parentKey && driveFolderIdMap[parentKey]
            ? driveFolderIdMap[parentKey]
            : inventory.folderId;
          try {
            driveFolderIdMap[folderDef.key] = await this._ensureDriveSubfolder(folderDef, parentDriveId, inventory, fetchOpts);
            if (folderDef.spaceId) folderSpaceByKey.set(folderDef.key, folderDef.spaceId);
          } catch (folderErr) {
            if (folderErr && (folderErr.isNetworkError || folderErr.isBackgroundSuspend)) throw folderErr;
            console.warn('[VienixDrive] Subfolder creation failed for', folderDef.name, folderErr);
            driveFolderIdMap[folderDef.key] = inventory.folderId;
          }
        }

        // Map active Space's default role keys ('book', 'drafts', 'archive') onto its Space-scoped Drive folder IDs
        ['book', 'drafts', 'archive'].forEach(role => {
          const scopedId = driveFolderIdMap[`space_role::${activeSpaceId}::${role}`];
          if (scopedId) {
            driveFolderIdMap[role] = scopedId;
            folderSpaceByKey.set(role, activeSpaceId);
          }
        });

        // 2. Plan uploads & moves for every non-empty chamber, folder file, and parked Space snapshot
        const localSnapshot = this._getLocalChamberSnapshot();
        const uploadTasks = [];
        const deleteTasks = [];
        const claimedRemoteIds = new Set();
        const usedNamesPerParent = new Map();
        const folderCounters = new Map();

        const claimFilename = (parentId, preferredBase, fallbackSuffix) => {
          if (!usedNamesPerParent.has(parentId)) usedNamesPerParent.set(parentId, new Set());
          const used = usedNamesPerParent.get(parentId);
          let candidate = `${preferredBase}.md`;
          if (used.has(candidate)) {
            candidate = `${preferredBase}_${fallbackSuffix || used.size}.md`;
          }
          used.add(candidate);
          return candidate;
        };

        const queueFilePlan = (opts) => {
          const {
            targetParentId,
            targetFilename,
            content,
            appProperties,
            matchFn
          } = opts;
          let primaryRemoteFile = matchFn();
          if (primaryRemoteFile) claimedRemoteIds.add(primaryRemoteFile.id);

          const localMd5 = md5Utf8(content);
          const remoteParents = primaryRemoteFile && Array.isArray(primaryRemoteFile.parents) ? primaryRemoteFile.parents : null;
          const sameParent = !!(primaryRemoteFile && (primaryRemoteFile.parentDriveId === targetParentId || (remoteParents && remoteParents.length === 1 && remoteParents[0] === targetParentId)));
          const sameProps = !!(
            primaryRemoteFile &&
            primaryRemoteFile.appProperties &&
            Object.keys(appProperties).every(k => String(appProperties[k]) === String(primaryRemoteFile.appProperties[k] || ''))
          );
          const sameContent = !!(primaryRemoteFile && primaryRemoteFile.md5Checksum && primaryRemoteFile.md5Checksum === localMd5);
          const sameName = !!(primaryRemoteFile && primaryRemoteFile.name === targetFilename);

          if (!options.forceFull && sameContent && sameName && sameParent && sameProps) {
            skippedUnchanged++;
          } else {
            uploadTasks.push({
              targetFilename,
              content,
              existingId: primaryRemoteFile ? primaryRemoteFile.id : null,
              existingName: primaryRemoteFile ? primaryRemoteFile.name : null,
              metaOpts: {
                parentId: targetParentId,
                appProperties,
                existingParentIds: remoteParents,
                existingAppProperties: primaryRemoteFile ? primaryRemoteFile.appProperties : null,
                mediaUnchanged: !options.forceFull && sameContent
              }
            });
          }
        };

        const items = Array.from(localSnapshot.values()).sort((a, b) => {
          if ((a.sortGroup || 0) !== (b.sortGroup || 0)) return (a.sortGroup || 0) - (b.sortGroup || 0);
          return (a.sortOrder || 0) - (b.sortOrder || 0);
        });

        for (const item of items) {
          const content = item.content || '';
          if (content.trim().length === 0) continue;

          const folderKey = item.folderKey || 'book';
          let targetParentId = driveFolderIdMap[folderKey];
          if (!targetParentId) {
            if (folderKey === 'book' || folderKey === 'drafts' || folderKey === 'archive') {
              const defName = folderKey === 'book' ? 'المجلد الرئيسي' : (folderKey === 'drafts' ? 'المسودات والأفكار السريعة' : 'الأرشيف والمفرغات');
              const spaceRootId = driveFolderIdMap[`space_root::${activeSpaceId}`] || inventory.folderId;
              const scopedKey = `space_role::${activeSpaceId}::${folderKey}`;
              targetParentId = await this._ensureDriveSubfolder({
                key: scopedKey,
                legacyKey: folderKey,
                name: defName,
                parent: `space_root::${activeSpaceId}`,
                driveParentKey: `space_root::${activeSpaceId}`,
                folderType: 'default',
                spaceId: activeSpaceId,
                role: folderKey
              }, spaceRootId, inventory, fetchOpts);
              driveFolderIdMap[scopedKey] = targetParentId;
              driveFolderIdMap[folderKey] = targetParentId;
              folderSpaceByKey.set(folderKey, activeSpaceId);
            } else {
              // Orphan leftover key not in customFolders: place safely into active Space main folder instead of creating ugly custom_* Drive folders
              targetParentId = driveFolderIdMap['book'] || driveFolderIdMap[`space_root::${activeSpaceId}`] || inventory.folderId;
            }
          }

          let orderInFolder;
          if (item.isChamber && item.chNum >= 1 && item.chNum <= 7) {
            orderInFolder = item.chNum;
          } else {
            const prevIdx = folderCounters.get(folderKey) || (folderKey === 'book' ? 7 : 0);
            orderInFolder = prevIdx + 1;
            folderCounters.set(folderKey, orderInFolder);
          }

          const numPrefix = String(orderInFolder).padStart(2, '0');
          const cleanTitle = this._sanitizeDriveName(item.title, item.isChamber ? `حجرة ${item.chNum}` : `ملف ${orderInFolder}`);
          const targetFilename = claimFilename(targetParentId, `${numPrefix}_${cleanTitle}`, item.fileId ? String(item.fileId).slice(-5) : item.num);
          const resolvedSpaceId = folderSpaceByKey.get(folderKey) || activeSpaceId;

          const appProperties = {
            vienixFolderKey: String(folderKey),
            vienixNum: String(item.isChamber ? item.chNum : (item.num || orderInFolder)),
            vienixFileId: String(item.fileId || ''),
            vienixChamber: item.isChamber ? String(item.chNum) : '',
            vienixSpaceId: String(resolvedSpaceId),
            vienixScope: 'active'
          };

          queueFilePlan({
            targetParentId,
            targetFilename,
            content,
            appProperties,
            matchFn: () => {
              let hit = null;
              if (item.fileId) {
                hit = inventory.allNoteFiles.find(rf => !claimedRemoteIds.has(rf.id) && rf.fileId === item.fileId);
              }
              if (!hit && item.isChamber) {
                hit = inventory.allNoteFiles.find(rf =>
                  !claimedRemoteIds.has(rf.id) &&
                  rf.scope !== 'parked_space' &&
                  (rf.chamberNum === item.chNum || (rf.isLegacyFlat && rf.chNum === item.chNum))
                );
              }
              if (!hit && typeof item.num === 'number' && item.num >= 8) {
                hit = inventory.allNoteFiles.find(rf =>
                  !claimedRemoteIds.has(rf.id) &&
                  !rf.fileId &&
                  rf.scope !== 'parked_space' &&
                  rf.chNum === item.num
                );
              }
              if (!hit) {
                hit = inventory.allNoteFiles.find(rf =>
                  !claimedRemoteIds.has(rf.id) &&
                  rf.scope !== 'parked_space' &&
                  rf.parentDriveId === targetParentId &&
                  rf.name === targetFilename
                );
              }
              return hit;
            }
          });
        }

        // Also mirror non-empty parked Spaces' chambers (1..7) & default role files inside their own Space folders
        try {
          const spaceRootEntries = targetFolders.filter(fd => fd.folderType === 'space' && fd.spaceId && fd.spaceId !== activeSpaceId);
          for (const spDef of spaceRootEntries) {
            const rawSnap = this._readAuthoritativeKey('vienix_space_chambers_' + spDef.spaceId);
            if (!rawSnap) continue;
            let snap = null;
            try { snap = typeof rawSnap === 'string' ? JSON.parse(rawSnap) : rawSnap; } catch (_) {}
            if (!snap || typeof snap !== 'object') continue;

            // Parked Chambers 1..7 -> inside <Space>/المجلد الرئيسي
            const parkedBookId = driveFolderIdMap[`space_role::${spDef.spaceId}::book`] || driveFolderIdMap[spDef.key] || inventory.folderId;
            if (snap.chambers) {
              for (let ch = 1; ch <= 7; ch++) {
                const cText = typeof snap.chambers[ch] === 'string' ? snap.chambers[ch] : '';
                if (cText.trim().length === 0) continue;
                const cMeta = (snap.chamberMetas && snap.chamberMetas[ch]) || {};
                let cTitle = (cMeta.customTitle || '').trim();
                if (!cTitle) {
                  const firstLine = cText.trim().split('\n')[0] || '';
                  cTitle = firstLine.replace(/^[#\-*>\s]+/, '').replace(/[*_~`]/g, '').trim().slice(0, 40) || `حجرة ${ch}`;
                }
                const parkedFileId = `parked_${spDef.spaceId}_ch_${ch}`;
                const targetFilename = claimFilename(parkedBookId, `${String(ch).padStart(2, '0')}_${this._sanitizeDriveName(cTitle, `حجرة ${ch}`)}`, `ch${ch}`);
                const appProperties = {
                  vienixFolderKey: `space_role::${spDef.spaceId}::book`,
                  vienixNum: String(ch),
                  vienixFileId: parkedFileId,
                  vienixChamber: '',
                  vienixSpaceId: String(spDef.spaceId),
                  vienixScope: 'parked_space'
                };
                queueFilePlan({
                  targetParentId: parkedBookId,
                  targetFilename,
                  content: cText,
                  appProperties,
                  matchFn: () => inventory.allNoteFiles.find(rf =>
                    !claimedRemoteIds.has(rf.id) &&
                    (rf.fileId === parkedFileId || (rf.scope === 'parked_space' && rf.parentDriveId === parkedBookId && rf.name === targetFilename))
                  )
                });
              }
            }

            // Parked defaultFiles ('book', 'drafts', 'archive')
            if (snap.defaultFiles && typeof snap.defaultFiles === 'object') {
              ['book', 'drafts', 'archive'].forEach(role => {
                const arr = snap.defaultFiles[role];
                if (!Array.isArray(arr) || arr.length === 0) return;
                const roleParentId = driveFolderIdMap[`space_role::${spDef.spaceId}::${role}`] || driveFolderIdMap[spDef.key] || inventory.folderId;
                arr.forEach((pf, idx) => {
                  const pfContent = (pf && pf.content) ? String(pf.content) : '';
                  if (pfContent.trim().length === 0) return;
                  const ord = (typeof pf.num === 'number' && pf.num >= 1) ? pf.num : (idx + 1);
                  const pfTitle = this._sanitizeDriveName(pf.title || `ملف ${ord}`, `ملف ${ord}`);
                  const parkedFileId = `parked_${spDef.spaceId}_${role}_${pf.id || ord}`;
                  const targetFilename = claimFilename(roleParentId, `${String(ord).padStart(2, '0')}_${pfTitle}`, String(ord));
                  const appProperties = {
                    vienixFolderKey: `space_role::${spDef.spaceId}::${role}`,
                    vienixNum: String(ord),
                    vienixFileId: parkedFileId,
                    vienixChamber: '',
                    vienixSpaceId: String(spDef.spaceId),
                    vienixScope: 'parked_space'
                  };
                  queueFilePlan({
                    targetParentId: roleParentId,
                    targetFilename,
                    content: pfContent,
                    appProperties,
                    matchFn: () => inventory.allNoteFiles.find(rf =>
                      !claimedRemoteIds.has(rf.id) &&
                      (rf.fileId === parkedFileId || (rf.scope === 'parked_space' && rf.parentDriveId === roleParentId && rf.name === targetFilename))
                    )
                  });
                });
              });
            }
          }
        } catch (parkedErr) {
          console.warn('[VienixDrive] Parked spaces sync warning:', parkedErr);
        }

        // Clean up unclaimed/orphan remote files & duplicate manifests AFTER uploads succeed
        inventory.allNoteFiles.forEach(rf => {
          if (!claimedRemoteIds.has(rf.id)) {
            deleteTasks.push(rf.id);
          }
        });
        if (Array.isArray(inventory.duplicateManifestIds)) {
          inventory.duplicateManifestIds.forEach(mid => deleteTasks.push(mid));
        }

        const activeDriveFolderIds = new Set(Object.values(driveFolderIdMap));
        const folderDeleteIds = [];
        inventory.subfolders.forEach(sf => {
          if (!activeDriveFolderIds.has(sf.id)) {
            folderDeleteIds.push(sf.id);
          }
        });

        if (uploadTasks.length > 0) {
          await runWithConcurrency(uploadTasks, 4, async (task) => {
            await this.uploadOrUpdateDriveFile(
              task.targetFilename,
              task.content,
              'text/markdown; charset=utf-8',
              task.existingId,
              task.existingName,
              fetchOpts,
              task.metaOpts
            );
            syncedChambers++;
          });
        }

        if (deleteTasks.length > 0) {
          await runWithConcurrency(deleteTasks, 4, async (fileId) => {
            try {
              await this.driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, Object.assign({ method: 'DELETE' }, fetchOpts));
            } catch (e) {
              if (e && String(e.message || '').includes('(HTTP 404)')) return;
              throw e;
            }
          });
        }

        if (folderDeleteIds.length > 0) {
          await runWithConcurrency(folderDeleteIds, 4, async (sfId) => {
            try {
              await this.driveFetch(`https://www.googleapis.com/drive/v3/files/${sfId}`, Object.assign({ method: 'DELETE' }, fetchOpts));
            } catch (e) {
              if (e && String(e.message || '').includes('(HTTP 404)')) return;
              throw e;
            }
          });
        }

        // 3. Build authoritative compact workspace manifest (preferring VienixIDB over stale localStorage)
        const manifest = {
          app: 'Vienix Markdown Editor',
          rawKeys: {}
        };

        const isLayoutKey = (k) => /^(?:vienix|yaser)_(?:dock_pos|split_pct|dock_version)/.test(k);
        const isRedundantLegacyKey = (k) => /^yaser_(?:chamber_|md_content)/.test(k);
        const isTransientOrMediaKey = (k) =>
          !k ||
          k.startsWith('vienix_history_') ||
          k.startsWith('vienix_folder_files_') ||
          k.startsWith('vienix_image_') ||
          k.startsWith('vienix_attachment_') ||
          SESSION_ONLY_KEYS.has(k) ||
          isLayoutKey(k) ||
          isRedundantLegacyKey(k);

        const readLatestKey = (k) => this._readAuthoritativeKey(k);

        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && (k.startsWith('vienix_') || k.startsWith('yaser_')) && !isTransientOrMediaKey(k)) {
            manifest.rawKeys[k] = localStorage.getItem(k);
          }
        }

        if (window.VienixIDB && window.VienixIDB.memoryCache) {
          Object.keys(window.VienixIDB.memoryCache).forEach(k => {
            if ((k.startsWith('vienix_') || k.startsWith('yaser_')) && !isTransientOrMediaKey(k)) {
              const idbVal = window.VienixIDB.memoryCache[k];
              if (idbVal !== undefined && idbVal !== null) {
                manifest.rawKeys[k] = idbVal;
              }
            }
          });
        }

        const referencedImageIds = new Set();
        const collectImageRefs = (text) => {
          if (!text || typeof text !== 'string') return;
          const uriMatches = text.match(/vienix-(?:img|image):\/\/([a-zA-Z0-9_-]+)/g);
          if (uriMatches) {
            uriMatches.forEach(m => {
              const id = m.replace(/^vienix-(?:img|image):\/\//i, '').trim();
              if (id) referencedImageIds.add(id);
            });
          }
          const attrMatches = text.match(/data-attachment-id=["']?([a-zA-Z0-9_-]+)/g);
          if (attrMatches) {
            attrMatches.forEach(m => {
              const id = m.replace(/^data-attachment-id=["']?/i, '').trim();
              if (id) referencedImageIds.add(id);
            });
          }
        };

        const allTargetNums = new Set([1, 2, 3, 4, 5, 6, 7]);
        manifest.folderFileSlots = {};
        localSnapshot.forEach(item => {
          if (typeof item.num === 'number' && item.num >= 1) {
            allTargetNums.add(item.num);
            manifest.rawKeys['vienix_chamber_' + item.num] = item.content || '';
            if (item.fileId && item.num >= 8) {
              manifest.folderFileSlots[item.num] = item.key;
            }
            if (item.meta) {
              manifest.rawKeys['vienix_chamber_meta_' + item.num] = typeof item.meta === 'string' ? item.meta : JSON.stringify(item.meta);
            }
            if (item.content && item.content.trim().length > 0) {
              collectImageRefs(item.content);
            }
          }
        });
        for (let ch = 1; ch <= 7; ch++) {
          if (manifest.rawKeys['vienix_chamber_' + ch] === undefined) {
            manifest.rawKeys['vienix_chamber_' + ch] = '';
          }
        }

        Object.keys(manifest.rawKeys).forEach(k => {
          const m = k.match(/^(?:vienix|yaser)_chamber_(?:meta_)?(\d+)$/);
          if (m && !allTargetNums.has(parseInt(m[1], 10))) {
            delete manifest.rawKeys[k];
          }
        });

        try {
          const rawCustomFolders = readLatestKey('vienix_custom_folders');
          if (rawCustomFolders) {
            manifest.customFolders = typeof rawCustomFolders === 'string' ? JSON.parse(rawCustomFolders) : rawCustomFolders;
            manifest.rawKeys['vienix_custom_folders'] = typeof rawCustomFolders === 'string' ? rawCustomFolders : JSON.stringify(rawCustomFolders);
          }
          const rawFolderOverrides = readLatestKey('vienix_folder_name_overrides');
          if (rawFolderOverrides) {
            manifest.folderNameOverrides = typeof rawFolderOverrides === 'string' ? JSON.parse(rawFolderOverrides) : rawFolderOverrides;
            manifest.rawKeys['vienix_folder_name_overrides'] = typeof rawFolderOverrides === 'string' ? rawFolderOverrides : JSON.stringify(rawFolderOverrides);
          }
          const rawDeletedFolders = readLatestKey('vienix_deleted_default_folders');
          if (rawDeletedFolders) {
            manifest.deletedDefaultFolders = typeof rawDeletedFolders === 'string' ? JSON.parse(rawDeletedFolders) : rawDeletedFolders;
            manifest.rawKeys['vienix_deleted_default_folders'] = typeof rawDeletedFolders === 'string' ? rawDeletedFolders : JSON.stringify(rawDeletedFolders);
          }
        } catch (e) {}

        // Explicitly bundle ALL vienix_folder_files_* (preferring VienixIDB first so stale/empty localStorage never masks IDB)
        manifest.folderFiles = {};
        try {
          const fkSet = new Set();
          if (window.VienixIDB && window.VienixIDB.memoryCache) {
            Object.keys(window.VienixIDB.memoryCache).forEach(k => {
              if (k && k.startsWith('vienix_folder_files_')) fkSet.add(k);
            });
          }
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith('vienix_folder_files_')) fkSet.add(k);
          }
          fkSet.forEach(k => {
            const rawFk = readLatestKey(k);
            if (rawFk !== null && rawFk !== undefined) {
              try {
                manifest.folderFiles[k] = typeof rawFk === 'string' ? JSON.parse(rawFk) : rawFk;
              } catch (e) {
                manifest.folderFiles[k] = rawFk;
              }
            }
          });

          let activeExpFile = null;
          const rawAct = readLatestKey('vienix_active_explorer_file');
          if (rawAct) activeExpFile = JSON.parse(rawAct);
          const ch8Content = this._readAuthoritativeKey('vienix_chamber_8') || this._readAuthoritativeKey('yaser_chamber_8') || '';

          if (activeExpFile && activeExpFile.folderKey && activeExpFile.fileId && ch8Content) {
            const fKey = 'vienix_folder_files_' + activeExpFile.folderKey;
            if (manifest.folderFiles[fKey] && Array.isArray(manifest.folderFiles[fKey])) {
              const activeF = manifest.folderFiles[fKey].find(item => item && item.id === activeExpFile.fileId);
              if (activeF) {
                activeF.content = ch8Content;
                activeF.updatedAt = Date.now();
              }
            }
          }

          Object.keys(manifest.folderFiles).forEach(fk => {
            const arr = manifest.folderFiles[fk];
            if (Array.isArray(arr)) {
              arr.forEach(item => { if (item && item.content) collectImageRefs(item.content); });
            }
          });
        } catch (e) {}

        if (window.VienixImages) {
          referencedImageIds.forEach(id => {
            const key = 'vienix_image_' + id;
            const imgData = window.VienixImages.getImage(id);
            if (imgData) manifest.rawKeys[key] = imgData;
          });
        }
        if (window.VienixIDB && window.VienixIDB.memoryCache) {
          referencedImageIds.forEach(id => {
            const imgKey = 'vienix_image_' + id;
            const attKey = 'vienix_attachment_' + id;
            if (!manifest.rawKeys[imgKey] && window.VienixIDB.memoryCache[imgKey]) {
              manifest.rawKeys[imgKey] = window.VienixIDB.memoryCache[imgKey];
            }
            if (window.VienixIDB.memoryCache[attKey]) {
              manifest.rawKeys[attKey] = window.VienixIDB.memoryCache[attKey];
            }
          });
        }

        const stablePayloadStr = JSON.stringify({
          rawKeys: manifest.rawKeys,
          customFolders: manifest.customFolders || null,
          folderNameOverrides: manifest.folderNameOverrides || null,
          deletedDefaultFolders: manifest.deletedDefaultFolders || null,
          folderFiles: manifest.folderFiles
        });
        const contentHash = md5Utf8(stablePayloadStr);
        const lastManifestHash = localStorage.getItem('vienix_drive_last_manifest_hash');
        const lastManifestMd5 = localStorage.getItem('vienix_drive_last_manifest_md5');

        const canSkipManifestUpload = !options.forceFull &&
          uploadTasks.length === 0 &&
          deleteTasks.length === 0 &&
          folderDeleteIds.length === 0 &&
          inventory.manifestFile &&
          lastManifestHash === contentHash &&
          inventory.manifestFile.md5Checksum &&
          inventory.manifestFile.md5Checksum === lastManifestMd5;

        if (!canSkipManifestUpload) {
          manifest.timestamp = new Date().toISOString();
          const manifestStr = JSON.stringify(manifest);
          const existingManifestName = inventory.manifestFile ? inventory.manifestFile.name : null;
          const existingManifestParents = inventory.manifestFile && Array.isArray(inventory.manifestFile.parents) ? inventory.manifestFile.parents : [inventory.folderId];
          await this.uploadOrUpdateDriveFile(
            'vienix_workspace_manifest.json',
            manifestStr,
            'application/json; charset=utf-8',
            inventory.manifestFile ? inventory.manifestFile.id : null,
            existingManifestName,
            fetchOpts,
            { parentId: inventory.folderId, existingParentIds: existingManifestParents }
          );
          localStorage.setItem('vienix_drive_last_manifest_hash', contentHash);
          localStorage.setItem('vienix_drive_last_manifest_md5', md5Utf8(manifestStr));
        }

        // 3. Mark success
        this.lastSyncTime = new Date();
        this.lastSyncError = null;
        localStorage.removeItem('vienix_drive_pending_sync');
        localStorage.setItem('vienix_drive_last_sync', this.lastSyncTime.toISOString());
        console.log(`[VienixDrive] Sync finished: ${syncedChambers} uploaded, ${skippedUnchanged} unchanged skipped.`);

        if (window.VienixStorage && typeof window.VienixStorage.updateStatusMeter === 'function') {
          window.VienixStorage.updateStatusMeter();
        }

        if (isManual || syncedChambers > 0 || !canSkipManifestUpload) {
          if (window.showToast) {
            const msg = syncedChambers === 0 && skippedUnchanged > 0
              ? `السحابة محدثة بالفعل (${skippedUnchanged} حجرة متطابقة) ☁️✓`
              : `تمت مزامنة ورفع مساحة العمل (${syncedChambers} محدثة / ${skippedUnchanged} مطابقة) إلى Google Drive بنجاح ☁️✓`;
            window.showToast(msg, 'success', 2500);
          }
        }
      } catch (err) {
        console.error('[VienixDrive] Sync failed:', err);
        const isTransient = isTransientNetworkError(err) || (err && err.isNetworkError);
        const isBackgroundSuspend = (err && err.isBackgroundSuspend) || (typeof document !== 'undefined' && document.visibilityState === 'hidden');

        if (isTransient) {
          localStorage.setItem('vienix_drive_pending_sync', 'true');
        }

        // Always reset syncing flag & refresh UI BEFORE any alert so button never freezes on "جارِ المزامنة..."
        this.isSyncing = false;
        this.lastSyncError = (!isManual && isBackgroundSuspend)
          ? 'في انتظار عودة الشاشة أو الاتصال لاستكمال المزامنة تلقائياً'
          : err.message;
        this.updateUI();

        if (!isManual) {
          // Background auto-sync never interrupts the user with a blocking alert() dialog
          if (isBackgroundSuspend || isTransient) {
            if (window.showToast && !isBackgroundSuspend) {
              window.showToast('توقفت المزامنة التلقائية مؤقتاً وستستكمل فور عودة الاتصال ☁️', 'info', 3000);
            }
          }
        } else {
          if (window.showToast) {
            window.showToast(`تعذر إتمام المزامنة مع Google Drive: ${err.message} ⚠️`, 'error', 4500);
          }
          alert(`تعذر إتمام المزامنة مع Google Drive:\n${err.message}`);
        }
      } finally {
        if (this.isSyncing) {
          this.isSyncing = false;
          this.updateUI();
        }
        if (queuedSyncOptions) {
          const nextOpts = queuedSyncOptions;
          queuedSyncOptions = null;
          setTimeout(() => {
            this.syncAllToDrive(nextOpts);
          }, 80);
        }
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 6. WORKSPACE INSPECTION HELPERS
    // ─────────────────────────────────────────────────────────────
    isLocalWorkspaceEmpty: function () {
      const readSync = (k, leg) => this._readAuthoritativeKey(k) || (leg ? this._readAuthoritativeKey(leg) : null);
      const maxCh = typeof window.VienixGetTotalChambers === 'function' ? window.VienixGetTotalChambers() : 8;
      let totalLength = 0;
      let otherChambersLength = 0;
      let ch1Text = '';

      for (let ch = 1; ch <= Math.max(8, maxCh); ch++) {
        const content = (readSync('vienix_chamber_' + ch, 'yaser_chamber_' + ch) || '') || (ch === 1 ? (readSync('vienix_md_content', 'yaser_md_content') || '') : '');
        const len = content.trim().length;
        totalLength += len;
        if (ch === 1) {
          ch1Text = content.trim();
        } else {
          otherChambersLength += len;
        }
      }

      // Check custom folders across both VienixIDB & localStorage
      try {
        const rawFolders = readSync('vienix_custom_folders');
        if (rawFolders) {
          const parsed = typeof rawFolders === 'string' ? JSON.parse(rawFolders) : rawFolders;
          if (Array.isArray(parsed) && parsed.length > 0) {
            totalLength += parsed.length * 10;
            otherChambersLength += parsed.length * 10;
          }
        }
        const folderKeySet = new Set();
        if (window.VienixIDB && window.VienixIDB.memoryCache) {
          Object.keys(window.VienixIDB.memoryCache).forEach(k => { if (k.startsWith('vienix_folder_files_')) folderKeySet.add(k); });
        }
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith('vienix_folder_files_')) folderKeySet.add(k);
        }
        folderKeySet.forEach(fk => {
          const rawF = readSync(fk);
          if (rawF) {
            const arr = typeof rawF === 'string' ? JSON.parse(rawF) : rawF;
            if (Array.isArray(arr) && arr.length > 0) {
              totalLength += arr.length * 10;
              otherChambersLength += arr.length * 10;
            }
          }
        });
        const rawPins = readSync('vienix_ai_word_pins_v1');
        if (rawPins) {
          const pinsObj = typeof rawPins === 'string' ? JSON.parse(rawPins) : rawPins;
          if (pinsObj && pinsObj.files && Object.keys(pinsObj.files).length > 0) {
            totalLength += 10;
            otherChambersLength += 10;
          }
        }
      } catch (e) {}

      if (totalLength === 0) return true;

      // If only chamber 1 has text, but it is the default welcome/intro template, treat as fresh/empty
      if (otherChambersLength === 0 && (
        ch1Text.includes('Vienix Markdown') ||
        ch1Text.includes('مرحباً بك في') ||
        ch1Text.includes('محرر ماركداون عربي')
      )) {
        return true;
      }

      return false;
    },

    getLocalLastModifiedTime: function () {
      let maxTime = 0;
      const scanMeta = (raw) => {
        if (!raw) return;
        try {
          const meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (meta && meta.updatedAt) {
            const t = Number(meta.updatedAt);
            if (!isNaN(t) && t > maxTime) maxTime = t;
          }
        } catch (e) {}
      };
      const maxCh = typeof window.VienixGetTotalChambers === 'function' ? window.VienixGetTotalChambers() : 8;
      for (let ch = 1; ch <= Math.max(8, maxCh); ch++) {
        scanMeta(this._readAuthoritativeKey('vienix_chamber_meta_' + ch) || this._readAuthoritativeKey('yaser_chamber_meta_' + ch));
      }
      try {
        const fkSet = new Set();
        if (window.VienixIDB && window.VienixIDB.memoryCache) {
          Object.keys(window.VienixIDB.memoryCache).forEach(k => { if (k.startsWith('vienix_folder_files_')) fkSet.add(k); });
        }
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith('vienix_folder_files_')) fkSet.add(k);
        }
        fkSet.forEach(fk => {
          const raw = this._readAuthoritativeKey(fk);
          if (!raw) return;
          const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (Array.isArray(arr)) {
            arr.forEach(f => {
              if (f && f.updatedAt) {
                const t = Number(f.updatedAt);
                if (!isNaN(t) && t > maxTime) maxTime = t;
              }
            });
          }
        });
        const rawPins = this._readAuthoritativeKey('vienix_ai_word_pins_v1');
        if (rawPins) {
          const pinsObj = typeof rawPins === 'string' ? JSON.parse(rawPins) : rawPins;
          if (pinsObj && pinsObj.files && typeof pinsObj.files === 'object') {
            Object.keys(pinsObj.files).forEach(fileKey => {
              const bucket = pinsObj.files[fileKey];
              if (!bucket || typeof bucket !== 'object') return;
              Object.keys(bucket).forEach(pid => {
                const entry = bucket[pid];
                if (!entry) return;
                const ts = typeof entry.updatedAt === 'number'
                  ? entry.updatedAt
                  : (entry.savedAt ? Date.parse(entry.savedAt) || 0 : 0);
                if (!isNaN(ts) && ts > maxTime) maxTime = ts;
              });
            });
          }
        }
      } catch (e) {}
      return maxTime;
    },

    // ─────────────────────────────────────────────────────────────
    // 7. PULL FROM DRIVE (WITH DIFF PREVIEW + SILENT BACKUP + SMART MERGE)
    // ─────────────────────────────────────────────────────────────

    /**
     * Collects local chamber and folder file data for sync & comparison without mutating folder numbering.
     * Returns a Map of canonicalKey ('ch:<N>' or 'file:<id>') -> snapshot entry
     */
    _getLocalChamberSnapshot: function () {
      const localItems = new Map();
      const folderDefs = this._getDriveTargetFolders();
      const folderNameMap = new Map(folderDefs.map(f => [f.key, f.name]));
      const usedSlotNums = new Set([1, 2, 3, 4, 5, 6, 7]);
      const ownedSlotNums = new Set();

      // 1. Gather fixed chambers 1 to 7
      for (let ch = 1; ch <= 7; ch++) {
        let content = this._readAuthoritativeKey('vienix_chamber_' + ch) || this._readAuthoritativeKey('yaser_chamber_' + ch) || '';
        const metaRaw = this._readAuthoritativeKey('vienix_chamber_meta_' + ch) || this._readAuthoritativeKey('yaser_chamber_meta_' + ch) || null;
        if (ch === 1 && !content) {
          content = this._readAuthoritativeKey('vienix_md_content') || this._readAuthoritativeKey('yaser_md_content') || '';
        }
        if (content && content.trim().length > 0) {
          let title = '';
          if (metaRaw) {
            try {
              const meta = typeof metaRaw === 'string' ? JSON.parse(metaRaw) : metaRaw;
              title = (meta && meta.customTitle) ? meta.customTitle : '';
            } catch (e) {}
          }
          localItems.set('ch:' + ch, {
            key: 'ch:' + ch,
            isChamber: true,
            chNum: ch,
            num: ch,
            displayNum: ch,
            folderKey: 'book',
            folderName: folderNameMap.get('book') || 'المجلد الرئيسي',
            fileId: '',
            content: content,
            meta: metaRaw,
            title: title || ('حجرة ' + ch),
            wordCount: (content.trim().match(/\S+/g) || []).length,
            sortGroup: 0,
            sortOrder: ch
          });
        }
      }

      // 2. Gather Explorer Folder Files from ALL folders (VienixIDB first, then localStorage)
      try {
        let activeExpFile = null;
        try {
          const rawAct = this._readAuthoritativeKey('vienix_active_explorer_file');
          if (rawAct) activeExpFile = typeof rawAct === 'string' ? JSON.parse(rawAct) : rawAct;
        } catch (e) {}

        const activeCh8Val = this._readAuthoritativeKey('vienix_chamber_8') || this._readAuthoritativeKey('yaser_chamber_8') || '';

        const allFolderKeys = new Set(['vienix_folder_files_book', 'vienix_folder_files_drafts', 'vienix_folder_files_archive']);
        folderDefs.forEach(fd => allFolderKeys.add('vienix_folder_files_' + fd.key));
        if (window.VienixIDB && window.VienixIDB.memoryCache) {
          Object.keys(window.VienixIDB.memoryCache).forEach(k => {
            if (k && k.startsWith('vienix_folder_files_')) allFolderKeys.add(k);
          });
        }
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith('vienix_folder_files_')) allFolderKeys.add(k);
        }

        const folderLists = new Map();
        let nextVirtualNum = 8;
        allFolderKeys.forEach(fk => {
          const raw = this._readAuthoritativeKey(fk);
          if (!raw) return;
          try {
            const list = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(list)) {
              folderLists.set(fk, list);
              list.forEach(f => {
                if (f && typeof f.num === 'number' && f.num >= nextVirtualNum) {
                  nextVirtualNum = f.num + 1;
                }
              });
            }
          } catch (e) {}
        });

        let seqOrder = 0;
        allFolderKeys.forEach(fk => {
          const folderKeyName = fk.replace('vienix_folder_files_', '');
          const fileList = folderLists.get(fk);
          if (!Array.isArray(fileList)) return;

          let listDirty = false;
          fileList.forEach((f, idx) => {
            if (!f) return;
            seqOrder++;
            let fileContent = f.content || '';
            if (activeExpFile && activeExpFile.fileId && activeExpFile.fileId === f.id && activeCh8Val && activeCh8Val.trim().length > 0 && f.content !== activeCh8Val) {
              fileContent = activeCh8Val;
              f.content = activeCh8Val;
              listDirty = true;
            }
            let uniqueSlotNum = (typeof f.num === 'number' && f.num >= 8 && !usedSlotNums.has(f.num)) ? f.num : null;
            if (uniqueSlotNum === null) {
              while (usedSlotNums.has(nextVirtualNum)) nextVirtualNum++;
              uniqueSlotNum = nextVirtualNum++;
            }
            usedSlotNums.add(uniqueSlotNum);
            ownedSlotNums.add(uniqueSlotNum);

            if (fileContent && fileContent.trim().length > 0) {
              const canonKey = f.id ? ('file:' + f.id) : ('file:' + folderKeyName + '_' + (f.num || (idx + 1)));
              const metaObj = {
                customTitle: f.title || ('ملف ' + (f.num || (idx + 1))),
                folder: folderKeyName,
                fileId: f.id || ''
              };
              localItems.set(canonKey, {
                key: canonKey,
                isChamber: false,
                chNum: null,
                num: uniqueSlotNum,
                displayNum: f.num || (idx + 1),
                folderKey: folderKeyName,
                folderName: folderNameMap.get(folderKeyName) || folderKeyName,
                fileId: f.id || '',
                content: fileContent,
                meta: JSON.stringify(metaObj),
                title: f.title || ('ملف ' + (f.num || (idx + 1))),
                wordCount: (fileContent.trim().match(/\S+/g) || []).length,
                sortGroup: 1,
                sortOrder: seqOrder
              });
            }
          });

          if (listDirty) {
            const jsonStr = JSON.stringify(fileList);
            if (window.VienixIDB && typeof window.VienixIDB.setSync === 'function') {
              window.VienixIDB.setSync(fk, jsonStr);
            }
            if (jsonStr.length < 50000) {
              try { localStorage.setItem(fk, jsonStr); } catch (_) {}
            }
          }
        });
      } catch (e) {
        console.warn('[VienixDrive] Error reading folder files for snapshot:', e);
      }

      // 3. Gather any orphan chamber keys stored in memoryCache / localStorage (8..infinity, not just <=50)
      const orphanNums = new Set();
      const scanKeyForChNum = (k) => {
        const m = k && k.match(/^(?:vienix|yaser)_chamber_(\d+)$/);
        if (m) {
          const n = parseInt(m[1], 10);
          if (n >= 8 && !ownedSlotNums.has(n)) orphanNums.add(n);
        }
      };
      if (window.VienixIDB && window.VienixIDB.memoryCache) {
        Object.keys(window.VienixIDB.memoryCache).forEach(scanKeyForChNum);
      }
      for (let i = 0; i < localStorage.length; i++) {
        scanKeyForChNum(localStorage.key(i));
      }

      Array.from(orphanNums).sort((a, b) => a - b).forEach(ch => {
        const content = this._readAuthoritativeKey('vienix_chamber_' + ch) || this._readAuthoritativeKey('yaser_chamber_' + ch) || '';
        const metaRaw = this._readAuthoritativeKey('vienix_chamber_meta_' + ch) || this._readAuthoritativeKey('yaser_chamber_meta_' + ch) || null;
        if (content && content.trim().length > 0) {
          let title = '';
          let folderKey = 'book';
          if (metaRaw) {
            try {
              const meta = typeof metaRaw === 'string' ? JSON.parse(metaRaw) : metaRaw;
              title = (meta && meta.customTitle) ? meta.customTitle : '';
              if (meta && meta.folder) folderKey = meta.folder;
            } catch (e) {}
          }
          localItems.set('ch:' + ch, {
            key: 'ch:' + ch,
            isChamber: false,
            chNum: ch,
            num: ch,
            displayNum: ch,
            folderKey,
            folderName: folderNameMap.get(folderKey) || folderKey,
            fileId: '',
            content: content,
            meta: metaRaw,
            title: title || ('ملف ' + ch),
            wordCount: (content.trim().match(/\S+/g) || []).length,
            sortGroup: 2,
            sortOrder: ch
          });
        }
      });

      return localItems;
    },

    /**
     * Extracts cloud workspace snapshot cleanly from manifest without double-counting folder files against rawKeys.
     * Returns a Map of canonicalKey ('ch:<N>' or 'file:<id>') -> snapshot entry
     */
    _getCloudChamberSnapshot: function (manifest) {
      const cloudItems = new Map();
      if (!manifest) return cloudItems;

      const folderNameMap = new Map([
        ['book', 'المجلد الرئيسي'],
        ['drafts', 'المسودات والأفكار السريعة'],
        ['archive', 'الأرشيف والمفرغات']
      ]);
      try {
        if (manifest.folderNameOverrides && typeof manifest.folderNameOverrides === 'object') {
          Object.keys(manifest.folderNameOverrides).forEach(k => folderNameMap.set(k, manifest.folderNameOverrides[k]));
        }
        const cfList = Array.isArray(manifest.customFolders)
          ? manifest.customFolders
          : (manifest.rawKeys && manifest.rawKeys['vienix_custom_folders'] ? JSON.parse(manifest.rawKeys['vienix_custom_folders']) : []);
        if (Array.isArray(cfList)) {
          cfList.forEach(cf => {
            if (cf && cf.key) {
              const ov = manifest.folderNameOverrides && manifest.folderNameOverrides[cf.key];
              folderNameMap.set(cf.key, ov || cf.name || cf.key);
            }
          });
        }
      } catch (e) {}

      // 1. Read folderFiles FIRST and track global numbers owned by folder files (prevents 74 + 69 = 143 double count!)
      const numToCanonKey = new Map();
      try {
        const cloudFolderKeys = new Set();
        if (manifest.folderFiles && typeof manifest.folderFiles === 'object') {
          Object.keys(manifest.folderFiles).forEach(k => {
            if (k.startsWith('vienix_folder_files_')) cloudFolderKeys.add(k);
          });
        }
        if (manifest.rawKeys && typeof manifest.rawKeys === 'object') {
          Object.keys(manifest.rawKeys).forEach(k => {
            if (k.startsWith('vienix_folder_files_')) cloudFolderKeys.add(k);
          });
        }

        let seqOrder = 0;
        cloudFolderKeys.forEach(k => {
          const folderKeyName = k.replace('vienix_folder_files_', '');
          let fileList = null;
          if (manifest.folderFiles && manifest.folderFiles[k]) {
            fileList = manifest.folderFiles[k];
          } else if (manifest.rawKeys && manifest.rawKeys[k]) {
            const raw = manifest.rawKeys[k];
            fileList = typeof raw === 'string' ? JSON.parse(raw) : raw;
          }
          if (Array.isArray(fileList)) {
            fileList.forEach((f, idx) => {
              if (!f) return;
              seqOrder++;
              const fileContent = f.content || '';
              if (fileContent && fileContent.trim().length > 0) {
                const canonKey = f.id ? ('file:' + f.id) : ('file:' + folderKeyName + '_' + (f.num || (idx + 1)));
                if (typeof f.num === 'number' && f.num >= 8 && !numToCanonKey.has(f.num)) {
                  numToCanonKey.set(f.num, canonKey);
                }
                cloudItems.set(canonKey, {
                  key: canonKey,
                  isChamber: false,
                  chNum: null,
                  num: typeof f.num === 'number' ? f.num : (idx + 1),
                  displayNum: typeof f.num === 'number' ? f.num : (idx + 1),
                  folderKey: folderKeyName,
                  folderName: folderNameMap.get(folderKeyName) || folderKeyName,
                  fileId: f.id || '',
                  content: fileContent,
                  meta: null,
                  title: f.title || ('ملف ' + (f.num || (idx + 1))),
                  wordCount: (fileContent.trim().match(/\S+/g) || []).length,
                  sortGroup: 1,
                  sortOrder: seqOrder
                });
              }
            });
          }
        });
      } catch (e) {}

      // 2. Read rawKeys chambers: Chambers 1..7 are fixed, >=8 only added if not already owned by a folderFile
      if (manifest.rawKeys) {
        const metaByCh = new Map();
        Object.keys(manifest.rawKeys).forEach(k => {
          const mMeta = k.match(/^(?:vienix|yaser)_chamber_meta_(\d+)$/);
          if (mMeta) {
            const chNum = parseInt(mMeta[1], 10);
            metaByCh.set(chNum, manifest.rawKeys[k]);
          }
        });

        Object.keys(manifest.rawKeys).forEach(k => {
          const m = k.match(/^(?:vienix|yaser)_chamber_(\d+)$/);
          if (!m) return;
          const chNum = parseInt(m[1], 10);
          const val = manifest.rawKeys[k];
          if (val === null || val === undefined || String(val).trim().length === 0) return;

          const metaVal = metaByCh.get(chNum) || null;
          let parsedMeta = null;
          if (metaVal) {
            try { parsedMeta = typeof metaVal === 'string' ? JSON.parse(metaVal) : metaVal; } catch (_) {}
          }
          const linkedByMeta = parsedMeta && parsedMeta.fileId && cloudItems.has('file:' + parsedMeta.fileId)
            ? ('file:' + parsedMeta.fileId)
            : null;
          const linkedBySlotMap = manifest.folderFileSlots && manifest.folderFileSlots[chNum] && cloudItems.has(manifest.folderFileSlots[chNum])
            ? manifest.folderFileSlots[chNum]
            : null;
          const existingFolderKey = numToCanonKey.get(chNum) || linkedBySlotMap || linkedByMeta;

          if (chNum >= 8 && existingFolderKey) {
            const existingEntry = cloudItems.get(existingFolderKey);
            if (existingEntry && (!existingEntry.content || !existingEntry.content.trim())) {
              const strVal = String(val);
              existingEntry.content = strVal;
              existingEntry.wordCount = (strVal.trim().match(/\S+/g) || []).length;
            }
            return;
          }

          const strVal = String(val);
          const canonKey = 'ch:' + chNum;
          let title = (parsedMeta && parsedMeta.customTitle) ? parsedMeta.customTitle : '';
          let folderKey = (parsedMeta && parsedMeta.folder && chNum >= 8) ? parsedMeta.folder : 'book';

          cloudItems.set(canonKey, {
            key: canonKey,
            isChamber: chNum <= 7,
            chNum: chNum <= 7 ? chNum : null,
            num: chNum,
            displayNum: chNum,
            folderKey,
            folderName: folderNameMap.get(folderKey) || folderKey,
            fileId: '',
            content: strVal,
            meta: metaVal,
            title: title || (chNum <= 7 ? ('حجرة ' + chNum) : ('ملف ' + chNum)),
            wordCount: (strVal.trim().match(/\S+/g) || []).length,
            sortGroup: chNum <= 7 ? 0 : 2,
            sortOrder: chNum
          });
        });
      }

      return cloudItems;
    },

    /**
     * Builds and shows the Diff Preview modal (Feature 4).
     * The user chooses: Full Replace, Smart Merge, or Cancel.
     */
    _showDiffPreviewModal: function (localChambers, cloudChambers, manifest) {
      const escapeText = (str) => String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const allKeys = Array.from(new Set([...localChambers.keys(), ...cloudChambers.keys()]));
      const getMeta = (k) => cloudChambers.get(k) || localChambers.get(k);

      allKeys.sort((a, b) => {
        const ma = getMeta(a);
        const mb = getMeta(b);
        if ((ma.sortGroup || 0) !== (mb.sortGroup || 0)) return (ma.sortGroup || 0) - (mb.sortGroup || 0);
        return (ma.sortOrder || 0) - (mb.sortOrder || 0);
      });

      let tableRows = '';
      let localOnlyCount = 0;
      let cloudOnlyCount = 0;
      let bothCount = 0;

      allKeys.forEach(k => {
        const hasLocal = localChambers.has(k);
        const hasCloud = cloudChambers.has(k);
        const lItem = hasLocal ? localChambers.get(k) : null;
        const cItem = hasCloud ? cloudChambers.get(k) : null;
        const metaItem = cItem || lItem;
        const localWords = lItem ? lItem.wordCount : 0;
        const cloudWords = cItem ? cItem.wordCount : 0;
        const displayTitle = (cItem && cItem.title) || (lItem && lItem.title) || 'بدون عنوان';

        let action = '';
        let actionColor = '';
        let actionIcon = '';

        if (hasCloud && hasLocal) {
          const movedFolder = !!(cItem && lItem && !cItem.isChamber && !lItem.isChamber && cItem.folderKey && lItem.folderKey && cItem.folderKey !== lItem.folderKey);
          const renamedTitle = !!(cItem && lItem && cItem.title && lItem.title && cItem.title !== lItem.title);
          action = movedFolder
            ? ('سيُنقل إلى ' + escapeText(cItem.folderName || cItem.folderKey))
            : (renamedTitle ? 'سيُحدَّث الاسم والمحتوى بالسحابة' : '\u0633\u064a\u064f\u0633\u062a\u0628\u062f\u0644 \u0628\u0627\u0644\u0633\u062d\u0627\u0628\u0629');
          actionColor = movedFolder ? '#0ea5e9' : '#6366f1';
          actionIcon = movedFolder ? '\uD83D\uDCC2' : '\uD83D\uDD04';
          bothCount++;
        } else if (hasCloud && !hasLocal) {
          action = '\u0633\u064a\u064f\u0636\u0627\u0641 \u0645\u0646 \u0627\u0644\u0633\u062d\u0627\u0628\u0629';
          actionColor = '#10b981';
          actionIcon = '\uD83D\uDCE5';
          cloudOnlyCount++;
        } else if (!hasCloud && hasLocal) {
          action = '\u26A0\uFE0F \u0633\u064a\u064f\u062d\u0630\u0641 (\u063a\u064a\u0631 \u0645\u0648\u062c\u0648\u062f \u0641\u064a \u0627\u0644\u0633\u062d\u0627\u0628\u0629)';
          actionColor = '#ef4444';
          actionIcon = '\uD83D\uDDD1\uFE0F';
          localOnlyCount++;
        }

        const labelHtml = metaItem.isChamber
          ? ('\u062d\u062c\u0631\u0629 ' + metaItem.chNum)
          : ('\u0645\u0644\u0641 ' + metaItem.displayNum + (metaItem.folderName ? (' <span style="display:block;font-size:0.68rem;font-weight:400;color:var(--text-muted);">' + escapeText(metaItem.folderName) + '</span>') : ''));

        tableRows += '<tr style="border-bottom:1px solid var(--border-color);">' +
          '<td style="padding:8px 10px; font-weight:600; white-space:nowrap;">' + labelHtml + '</td>' +
          '<td style="padding:8px 10px; max-width:120px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="' + escapeText(displayTitle) + '">' + escapeText(displayTitle) + '</td>' +
          '<td style="padding:8px 10px; text-align:center;">' +
            (hasLocal ? '<span style="color:#10b981;">\u2705 (' + localWords + ' \u0643\u0644\u0645\u0629)</span>' : '<span style="color:var(--text-muted);">\u2014</span>') +
          '</td>' +
          '<td style="padding:8px 10px; text-align:center;">' +
            (hasCloud ? '<span style="color:#6366f1;">\u2705 (' + cloudWords + ' \u0643\u0644\u0645\u0629)</span>' : '<span style="color:var(--text-muted);">\u2014</span>') +
          '</td>' +
          '<td style="padding:8px 10px; color:' + actionColor + '; font-size:0.8rem; font-weight:600;">' +
            actionIcon + ' ' + action +
          '</td>' +
          '</tr>';
      });

      var summaryParts = [];
      if (bothCount > 0) summaryParts.push('<span style="background:rgba(99,102,241,0.12); color:#6366f1; padding:4px 10px; border-radius:6px; font-size:0.78rem; font-weight:600; border:1px solid rgba(99,102,241,0.3);">\uD83D\uDD04 ' + bothCount + ' \u0645\u0634\u062a\u0631\u0643\u0629</span>');
      if (cloudOnlyCount > 0) summaryParts.push('<span style="background:rgba(16,185,129,0.12); color:#10b981; padding:4px 10px; border-radius:6px; font-size:0.78rem; font-weight:600; border:1px solid rgba(16,185,129,0.3);">\uD83D\uDCE5 ' + cloudOnlyCount + ' \u062c\u062f\u064a\u062f\u0629 \u0645\u0646 \u0627\u0644\u0633\u062d\u0627\u0628\u0629</span>');
      if (localOnlyCount > 0) summaryParts.push('<span style="background:rgba(239,68,68,0.12); color:#ef4444; padding:4px 10px; border-radius:6px; font-size:0.78rem; font-weight:600; border:1px solid rgba(239,68,68,0.3);">\u26A0\uFE0F ' + localOnlyCount + ' \u0633\u062a\u064f\u062d\u0630\u0641 \u0625\u0646 \u0644\u0645 \u062a\u062f\u0645\u062c</span>');
      var summaryHtml = '<div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px;">' + summaryParts.join('') + '</div>';

      var modalContent =
        summaryHtml +
        '<div style="max-height:260px; overflow-y:auto; border:1px solid var(--border-color); border-radius:8px;">' +
          '<table style="width:100%; border-collapse:collapse; font-size:0.82rem;">' +
            '<thead>' +
              '<tr style="background:var(--bg-canvas); position:sticky; top:0; z-index:1;">' +
                '<th style="padding:8px 10px; text-align:right; font-weight:700; white-space:nowrap;">\u0627\u0644\u0631\u0642\u0645</th>' +
                '<th style="padding:8px 10px; text-align:right; font-weight:700;">\u0627\u0644\u0639\u0646\u0648\u0627\u0646</th>' +
                '<th style="padding:8px 10px; text-align:center; font-weight:700;">\uD83D\uDCF1 \u0627\u0644\u062c\u0647\u0627\u0632</th>' +
                '<th style="padding:8px 10px; text-align:center; font-weight:700;">\u2601\uFE0F \u0627\u0644\u0633\u062d\u0627\u0628\u0629</th>' +
                '<th style="padding:8px 10px; text-align:right; font-weight:700;">\u0627\u0644\u0625\u062c\u0631\u0627\u0621</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody>' + tableRows + '</tbody>' +
          '</table>' +
        '</div>';

      var hasLocalOnly = localOnlyCount > 0;

      var overlay = document.getElementById('vienix-custom-modal-overlay');
      if (overlay) overlay.remove();

      overlay = document.createElement('div');
      overlay.id = 'vienix-custom-modal-overlay';
      overlay.className = 'vienix-custom-modal-overlay active';

      var footerButtons;
      if (hasLocalOnly) {
        footerButtons =
          '<div style="display:flex; gap:8px; flex-wrap:wrap; width:100%;">' +
            '<button class="btn btn-ghost" id="vienix-diff-cancel-btn" style="flex:0 0 auto;">\u0625\u0644\u063a\u0627\u0621</button>' +
            '<button class="btn btn-primary" id="vienix-diff-replace-btn" style="flex:1; background:#ef4444; border-color:#ef4444;">' +
              '\uD83D\uDDD1\uFE0F \u0627\u0633\u062a\u0628\u062f\u0627\u0644 \u0643\u0627\u0645\u0644 (\u062d\u0630\u0641 ' + localOnlyCount + ' \u062d\u062c\u0631\u0629 \u0645\u062d\u0644\u064a\u0629)' +
            '</button>' +
            '<button class="btn btn-primary" id="vienix-diff-merge-btn" style="flex:1; background:#10b981; border-color:#10b981;">' +
              '\uD83D\uDD00 \u062f\u0645\u062c \u0630\u0643\u064a (\u0627\u0644\u0627\u062d\u062a\u0641\u0627\u0638 \u0628\u0627\u0644\u062d\u062c\u0631\u0627\u062a \u0627\u0644\u0645\u062d\u0644\u064a\u0629)' +
            '</button>' +
          '</div>';
      } else {
        footerButtons =
          '<div style="display:flex; gap:8px; flex-wrap:wrap; width:100%;">' +
            '<button class="btn btn-ghost" id="vienix-diff-cancel-btn" style="flex:0 0 auto;">\u0625\u0644\u063a\u0627\u0621</button>' +
            '<button class="btn btn-primary" id="vienix-diff-replace-btn" style="flex:1;">' +
              '\u2705 \u0645\u062a\u0627\u0628\u0639\u0629 \u0627\u0644\u0627\u0633\u062a\u064a\u0631\u0627\u062f \u0645\u0646 \u0627\u0644\u0633\u062d\u0627\u0628\u0629' +
            '</button>' +
          '</div>';
      }

      overlay.innerHTML =
        '<div class="vienix-custom-modal" onclick="event.stopPropagation()" style="max-width:680px;">' +
          '<div class="vienix-custom-modal-header">' +
            '<div style="display:flex; align-items:center; gap:8px;">' +
              '<span style="font-size:1.4rem;">\uD83D\uDCCA</span>' +
              '<h3 style="margin:0; font-size:1.05rem; font-weight:700;">\u0645\u0642\u0627\u0631\u0646\u0629 \u0628\u064a\u0627\u0646\u0627\u062a\u0643 \u0642\u0628\u0644 \u0627\u0644\u0627\u0633\u062a\u064a\u0631\u0627\u062f</h3>' +
            '</div>' +
            '<button class="vienix-custom-modal-close" id="vienix-diff-close-btn">&times;</button>' +
          '</div>' +
          '<div class="vienix-custom-modal-body" style="padding:16px 20px;">' +
            modalContent +
            '<p style="color:var(--text-muted); font-size:0.75rem; margin-top:12px;">\uD83D\uDCBE \u0633\u064a\u062a\u0645 \u0625\u0646\u0634\u0627\u0621 \u0646\u0633\u062e\u0629 \u0627\u062d\u062a\u064a\u0627\u0637\u064a\u0629 \u0645\u0624\u0642\u062a\u0629 \u062a\u0644\u0642\u0627\u0626\u064a\u0627\u064b \u0642\u0628\u0644 \u0623\u064a \u062a\u063a\u064a\u064a\u0631 \u0644\u062d\u0645\u0627\u064a\u0629 \u0628\u064a\u0627\u0646\u0627\u062a\u0643.</p>' +
          '</div>' +
          '<div class="vienix-custom-modal-footer" style="padding:12px 20px;">' +
            footerButtons +
          '</div>' +
        '</div>';

      document.body.appendChild(overlay);

      return new Promise(function (resolve) {
        var closeBtn = document.getElementById('vienix-diff-close-btn');
        var cancelBtn = document.getElementById('vienix-diff-cancel-btn');
        var replaceBtn = document.getElementById('vienix-diff-replace-btn');
        var mergeBtn = document.getElementById('vienix-diff-merge-btn');

        var cleanup = function () { if (overlay.parentNode) overlay.remove(); };

        closeBtn.addEventListener('click', function () { cleanup(); resolve('cancel'); });
        cancelBtn.addEventListener('click', function () { cleanup(); resolve('cancel'); });
        replaceBtn.addEventListener('click', function () { cleanup(); resolve('replace'); });
        if (mergeBtn) {
          mergeBtn.addEventListener('click', function () { cleanup(); resolve('merge'); });
        }
      });
    },

    pullFromDrive: async function (options = {}) {
      if (this.isSyncing) return;
      this.isSyncing = true;
      this.updateUI();

      try {
        if (window.VienixIDB && typeof window.VienixIDB.openDB === 'function') {
          try { await window.VienixIDB.openDB(); } catch (_) {}
        }

        await this.ensureValidToken(options.interactive || false);
        const inventory = await this.getFolderInventory({ _allowBackgroundResume: true });
        let manifest = null;

        // 1. Read manifest strictly — never proceed with an empty stub if manifest download/parse fails!
        let hasAuthoritativeManifest = false;
        if (inventory.manifestFile) {
          try {
            const res = await this.driveFetch('https://www.googleapis.com/drive/v3/files/' + inventory.manifestFile.id + '?alt=media', { _allowBackgroundResume: true });
            const rawText = await res.text();
            manifest = JSON.parse(rawText);
            hasAuthoritativeManifest = !!(manifest && typeof manifest === 'object');
          } catch (e) {
            if (e && (e.isNetworkError || e.isBackgroundSuspend)) throw e;
            throw new Error('تعذر تحميل أو قراءة فهرس مساحة العمل من Google Drive (vienix_workspace_manifest.json). يرجى المحاولة مرة أخرى لضمان سلامة المجلدات.');
          }
        }

        if (!manifest || typeof manifest !== 'object') {
          manifest = { app: 'Vienix Markdown Editor', rawKeys: {}, customFolders: [], folderFiles: {} };
        }
        if (!manifest.rawKeys || typeof manifest.rawKeys !== 'object') manifest.rawKeys = {};

        // Normalize customFolders & folderFiles cleanly before downloading .md files
        const parseArr = (val) => {
          if (Array.isArray(val)) return val;
          if (typeof val === 'string') {
            try { const p = JSON.parse(val); return Array.isArray(p) ? p : null; } catch (_) {}
          }
          return null;
        };
        let customFoldersArr = parseArr(manifest.customFolders) || parseArr(manifest.rawKeys['vienix_custom_folders']) || [];
        manifest.customFolders = customFoldersArr;

        if (!manifest.folderFiles || typeof manifest.folderFiles !== 'object') {
          manifest.folderFiles = {};
        }
        Object.keys(manifest.rawKeys).forEach(k => {
          if (k.startsWith('vienix_folder_files_') && !manifest.folderFiles[k]) {
            const parsed = parseArr(manifest.rawKeys[k]);
            if (parsed) manifest.folderFiles[k] = parsed;
          }
        });

        // 2. Reconcile any subfolders physically present in Drive (fallback even if manifest omitted a folder!)
        if (Array.isArray(inventory.subfolders) && inventory.subfolders.length > 0) {
          const cfByKey = new Map(customFoldersArr.filter(f => f && f.key).map(f => [f.key, f]));
          inventory.subfolders.forEach(sf => {
            if (!sf || !sf.folderKey) return;
            if (
              sf.folderKey === 'book' ||
              sf.folderKey === 'drafts' ||
              sf.folderKey === 'archive' ||
              sf.folderType === 'space' ||
              sf.folderType === 'default' ||
              sf.folderKey.startsWith('space_root::') ||
              sf.folderKey.startsWith('space_role::')
            ) {
              return;
            }
            if (!cfByKey.has(sf.folderKey)) {
              let normalizedParent = sf.parentKey || null;
              if (normalizedParent && normalizedParent.startsWith('space_root::')) {
                normalizedParent = null;
              } else if (normalizedParent && normalizedParent.startsWith('space_role::')) {
                const roleMatch = normalizedParent.match(/^space_role::[^:]+::(book|drafts|archive)$/);
                normalizedParent = roleMatch ? roleMatch[1] : null;
              }
              const newFolder = {
                key: sf.folderKey,
                name: sf.name,
                desc: 'مجلد مستعاد من Google Drive',
                isCustom: true,
                parent: normalizedParent
              };
              if (sf.spaceId && sf.spaceId !== 'main') {
                newFolder.spaceId = sf.spaceId;
              }
              customFoldersArr.push(newFolder);
              cfByKey.set(sf.folderKey, newFolder);
            }
          });
        }

        // Preserve custom folders, overrides, deleted defaults into rawKeys
        manifest.rawKeys['vienix_custom_folders'] = JSON.stringify(customFoldersArr);
        if (manifest.folderNameOverrides && !manifest.rawKeys['vienix_folder_name_overrides']) {
          manifest.rawKeys['vienix_folder_name_overrides'] = JSON.stringify(manifest.folderNameOverrides);
        }
        if (manifest.deletedDefaultFolders && !manifest.rawKeys['vienix_deleted_default_folders']) {
          manifest.rawKeys['vienix_deleted_default_folders'] = JSON.stringify(manifest.deletedDefaultFolders);
        }

        let hasChambers = false;
        const downloadedFixedChambers = new Set();

        // 3. Download all .md note files (both inside Drive subfolders & legacy flat root files) in concurrency 4
        const parseTitleFromDriveName = (fname, num) => {
          let base = String(fname || '').replace(/\.md$/i, '');
          const leg = base.match(/^Chamber_\d+(?:_(.*))?$/i);
          if (leg) {
            return (leg[1] || '').replace(/_/g, ' ').trim();
          }
          const subM = base.match(/^\d+_(.+)$/);
          if (subM) {
            return subM[1].replace(/_/g, ' ').trim();
          }
          return base.replace(/_/g, ' ').trim() || (num ? ('ملف ' + num) : 'ملف');
        };

        await runWithConcurrency(inventory.allNoteFiles, 4, async (file) => {
          try {
            if (file.scope === 'parked_space' || (file.fileId && String(file.fileId).startsWith('parked_'))) {
              hasChambers = true;
              return;
            }
            const res = await this.driveFetch('https://www.googleapis.com/drive/v3/files/' + file.id + '?alt=media', { _allowBackgroundResume: true });
            const text = await res.text();
            const cleanText = (text !== null && text !== undefined) ? text : '';
            const chNum = file.chNum;
            const derivedTitle = parseTitleFromDriveName(file.name, chNum);

            // Resolve owning folderKey (handle legacy flat Chamber_N.md files matching manifest.folderFiles!)
            let resolvedFolderKey = file.folderKey || 'book';
            let matchedFolderArrKey = null;
            let matchedItem = null;

            if (file.fileId) {
              for (const fk of Object.keys(manifest.folderFiles)) {
                const arr = manifest.folderFiles[fk];
                if (Array.isArray(arr)) {
                  const hit = arr.find(it => it && it.id === file.fileId);
                  if (hit) {
                    matchedItem = hit;
                    matchedFolderArrKey = fk;
                    resolvedFolderKey = fk.replace('vienix_folder_files_', '');
                    break;
                  }
                }
              }
            }

            if (!matchedItem && file.isLegacyFlat && typeof chNum === 'number' && chNum >= 8) {
              for (const fk of Object.keys(manifest.folderFiles)) {
                const arr = manifest.folderFiles[fk];
                if (Array.isArray(arr)) {
                  const hit = arr.find(it => it && (it.num === chNum || (derivedTitle && it.title === derivedTitle)));
                  if (hit) {
                    matchedItem = hit;
                    matchedFolderArrKey = fk;
                    resolvedFolderKey = fk.replace('vienix_folder_files_', '');
                    break;
                  }
                }
              }
            }

            const isFixedChamber = (file.chamberNum && file.chamberNum >= 1 && file.chamberNum <= 7 && !matchedItem) ||
              (resolvedFolderKey === 'book' && typeof chNum === 'number' && chNum >= 1 && chNum <= 7 && !file.fileId && !matchedItem);

            // When an authoritative manifest exists, NEVER resurrect orphaned/moved/emptied .md files left behind in Drive
            if (hasAuthoritativeManifest) {
              if (file.fileId && !matchedItem) {
                return;
              }
              if (isFixedChamber) {
                const ch = file.chamberNum || chNum;
                const manifestChVal = manifest.rawKeys['vienix_chamber_' + ch] || (ch === 1 ? manifest.rawKeys['vienix_md_content'] : '') || '';
                if (String(manifestChVal).trim().length === 0) {
                  return;
                }
              }
            }

            if (isFixedChamber) {
              const ch = file.chamberNum || chNum;
              downloadedFixedChambers.add(ch);
              manifest.rawKeys['vienix_chamber_' + ch] = cleanText;
              if (ch === 1) manifest.rawKeys['vienix_md_content'] = cleanText;

              let metaObj = null;
              const existingMeta = manifest.rawKeys['vienix_chamber_meta_' + ch];
              if (existingMeta) {
                try { metaObj = typeof existingMeta === 'string' ? JSON.parse(existingMeta) : existingMeta; } catch (_) {}
              }
              if (!metaObj) {
                metaObj = {
                  customTitle: derivedTitle,
                  folder: 'book',
                  updatedAt: file.modifiedTime ? new Date(file.modifiedTime).getTime() : Date.now()
                };
              } else if (derivedTitle && !metaObj.customTitle) {
                metaObj.customTitle = derivedTitle;
              }
              manifest.rawKeys['vienix_chamber_meta_' + ch] = JSON.stringify(metaObj);
            } else {
              // Folder file (in book >=8, drafts, archive, or custom subfolder)
              const fk = matchedFolderArrKey || ('vienix_folder_files_' + resolvedFolderKey);
              if (!Array.isArray(manifest.folderFiles[fk])) manifest.folderFiles[fk] = [];
              const targetArr = manifest.folderFiles[fk];

              if (!matchedItem) {
                matchedItem = targetArr.find(it =>
                  it && (
                    (file.fileId && it.id === file.fileId) ||
                    (typeof chNum === 'number' && chNum >= 8 && it.num === chNum) ||
                    (derivedTitle && it.title === derivedTitle)
                  )
                );
              }
              if (matchedItem) {
                matchedItem.content = cleanText;
                if (!hasAuthoritativeManifest && derivedTitle && (!matchedItem.title || matchedItem.title.startsWith('ملف '))) {
                  matchedItem.title = derivedTitle;
                }
              } else if (!hasAuthoritativeManifest) {
                const subOrderMatch = file.name.match(/^(\d+)_/);
                const fallbackNum = typeof chNum === 'number' ? chNum : (subOrderMatch ? parseInt(subOrderMatch[1], 10) : (targetArr.length + (resolvedFolderKey === 'book' ? 8 : 1)));
                targetArr.push({
                  id: file.fileId || ('drv_' + file.id),
                  num: fallbackNum,
                  title: derivedTitle,
                  content: cleanText,
                  words: (cleanText.trim().match(/\S+/g) || []).length,
                  chars: cleanText.trim().length,
                  updatedAt: file.modifiedTime ? new Date(file.modifiedTime).getTime() : Date.now()
                });
              }

              if (typeof chNum === 'number' && chNum >= 8 && (!hasAuthoritativeManifest || matchedItem)) {
                manifest.rawKeys['vienix_chamber_' + chNum] = cleanText;
              }
            }

            hasChambers = true;
          } catch (err) {
            if (err && (err.isNetworkError || err.isBackgroundSuspend)) throw err;
            console.warn('[VienixDrive] Failed reading note file from Drive:', file.name, err);
          }
        });

        // Clear fixed chambers 1..7 locally if Drive has .md files and that chamber does not exist on Drive
        if (inventory.allNoteFiles.length > 0) {
          for (let ch = 1; ch <= 7; ch++) {
            if (!downloadedFixedChambers.has(ch) && (!manifest.rawKeys['vienix_chamber_' + ch] || String(manifest.rawKeys['vienix_chamber_' + ch]).trim() === '')) {
              manifest.rawKeys['vienix_chamber_' + ch] = '';
              if (ch === 1) manifest.rawKeys['vienix_md_content'] = '';
              delete manifest.rawKeys['vienix_chamber_meta_' + ch];
            }
          }
        }

        // Sync normalized folderFiles back into rawKeys so both forms remain consistent
        Object.keys(manifest.folderFiles).forEach(fk => {
          if (Array.isArray(manifest.folderFiles[fk])) {
            manifest.rawKeys[fk] = JSON.stringify(manifest.folderFiles[fk]);
            if (manifest.folderFiles[fk].some(f => f && ((f.content && f.content.trim().length > 0) || f.title))) {
              hasChambers = true;
            }
          }
        });

        if (!hasChambers && inventory.manifestFile) {
          Object.keys(manifest.rawKeys).forEach(k => {
            if (k.includes('chamber') && !k.includes('meta')) {
              const v = manifest.rawKeys[k];
              if (v && String(v).trim().length > 0) hasChambers = true;
            }
          });
        }

        if (!hasChambers && customFoldersArr.length === 0) {
          if (window.VienixStorage && typeof window.VienixStorage.showCustomModal === 'function') {
            window.VienixStorage.showCustomModal({
              title: '\u062a\u0646\u0628\u064a\u0647 \u0627\u0644\u0627\u0633\u062a\u064a\u0631\u0627\u062f',
              icon: '\u26A0\uFE0F',
              content: '<p style="color:var(--text-secondary);">\u0644\u0645 \u064a\u062a\u0645 \u0627\u0644\u0639\u062b\u0648\u0631 \u0639\u0644\u0649 \u0645\u0644\u0641\u0627\u062a \u0623\u0648 \u0646\u0635\u0648\u0635 \u0633\u0627\u0628\u0642\u0629 \u0641\u064a \u0645\u062c\u0644\u062f Vienix Notes \u0639\u0644\u0649 Google Drive.</p>',
              confirmText: '\u062d\u0633\u0646\u0627\u064b'
            });
          } else {
            alert('\u0644\u0645 \u064a\u062a\u0645 \u0627\u0644\u0639\u062b\u0648\u0631 \u0639\u0644\u0649 \u0645\u0644\u0641\u0627\u062a \u0633\u0627\u0628\u0642\u0629 \u0641\u064a \u0645\u062c\u0644\u062f Vienix Notes \u0639\u0644\u0649 Google Drive.');
          }
          return;
        }

        // ──────────────────────────────────────────────
        // Feature 4: DIFF PREVIEW — accurate file-by-file comparison
        // ──────────────────────────────────────────────
        const localChambers = this._getLocalChamberSnapshot();
        const cloudChambers = this._getCloudChamberSnapshot(manifest);

        let hasLocalOnlyFiles = false;
        localChambers.forEach(function (_, key) {
          if (!cloudChambers.has(key)) hasLocalOnlyFiles = true;
        });

        let userChoice = 'replace';

        if (!options.force || hasLocalOnlyFiles) {
          this.isSyncing = false;
          this.updateUI();
          userChoice = await this._showDiffPreviewModal(localChambers, cloudChambers, manifest);
          this.isSyncing = true;
          this.updateUI();
        }

        if (userChoice === 'cancel') {
          console.log('[VienixDrive] Pull cancelled by user after diff preview.');
          return;
        }

        // ──────────────────────────────────────────────
        // Feature 3: SILENT BACKUP — safety net before any destructive action
        // ──────────────────────────────────────────────
        if (localChambers.size > 0 && window.VienixStorage && typeof window.VienixStorage.createSilentBackup === 'function') {
          console.log('[VienixDrive] Creating silent pre-pull backup...');
          window.VienixStorage.createSilentBackup();
        }

        // ──────────────────────────────────────────────
        // Execute the chosen strategy
        // ──────────────────────────────────────────────
        this.lastSyncTime = new Date();
        this.lastSyncError = null;
        localStorage.setItem('vienix_drive_last_sync', this.lastSyncTime.toISOString());

        if (userChoice === 'merge' && window.VienixStorage && typeof window.VienixStorage.applyMerge === 'function') {
          await window.VienixStorage.applyMerge(manifest);
        } else {
          if (window.VienixStorage && typeof window.VienixStorage.applyRestore === 'function') {
            await window.VienixStorage.applyRestore(manifest);
          } else {
            console.error('[VienixDrive] CANNOT RESTORE: VienixStorage or applyRestore not available!', window.VienixStorage);
          }
        }
        return;
      } catch (err) {
        console.error('[VienixDrive] Pull error:', err);
        this.isSyncing = false;
        this.lastSyncError = err.message;
        this.updateUI();
        alert('\u062d\u062f\u062b \u062e\u0637\u0623 \u0623\u062b\u0646\u0627\u0621 \u0627\u0644\u0627\u0633\u062a\u064a\u0631\u0627\u062f \u0645\u0646 Google Drive: ' + err.message);
      } finally {
        if (this.isSyncing) {
          this.isSyncing = false;
          this.updateUI();
        }
        if (queuedSyncOptions) {
          const nextOpts = queuedSyncOptions;
          queuedSyncOptions = null;
          setTimeout(() => {
            this.syncAllToDrive(nextOpts);
          }, 80);
        }
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 8. SMART BI-DIRECTIONAL SYNC
    // ─────────────────────────────────────────────────────────────
    smartSync: async function (options = {}) {
      if (this.isSyncing) return;

      try {
        await this.ensureValidToken(true);
      } catch (e) {
        return;
      }

      this.isSyncing = true;
      this.updateUI();

      try {
        if (window.VienixIDB && typeof window.VienixIDB.openDB === 'function') {
          try { await window.VienixIDB.openDB(); } catch (_) {}
        }

        const isLocalEmpty = this.isLocalWorkspaceEmpty();
        const inventory = await this.getFolderInventory({ _allowBackgroundResume: true });

        // 1. Local is completely empty, and Drive has files -> Auto PULL
        if (isLocalEmpty && inventory.hasRemoteData) {
          console.log('[VienixDrive] SmartSync: Local is empty and Drive has files -> Pulling from Drive...');
          this.isSyncing = false;
          await this.pullFromDrive({ force: true, interactive: false });
          return;
        }

        // 2. Drive has no data, Local has data -> Auto PUSH
        if (!isLocalEmpty && !inventory.hasRemoteData) {
          console.log('[VienixDrive] SmartSync: Drive is empty and Local has files -> Pushing to Drive...');
          this.isSyncing = false;
          await this.syncAllToDrive({ force: true, interactive: false, manual: true });
          return;
        }

        // 3. Both are empty
        if (isLocalEmpty && !inventory.hasRemoteData) {
          this.isSyncing = false;
          this.updateUI();
          if (window.VienixStorage && typeof window.VienixStorage.showCustomModal === 'function') {
            window.VienixStorage.showCustomModal({
              title: 'Google Drive متصل ☁️',
              icon: 'ℹ️',
              content: '<p style="color:var(--text-secondary);">مساحة العمل فارغة حالياً على هذا الجهاز وعلى Google Drive. ابدأ بكتابة نصوصك وسيتم حفظها ومزامنتها تلقائياً.</p>',
              confirmText: 'حسناً'
            });
          }
          return;
        }

        // 4. Both have data -> Compare timestamps
        const localTime = this.getLocalLastModifiedTime();
        const remoteTime = inventory.remoteTime || 0;

        // If remote is noticeably newer (more than 5 seconds newer than local)
        if (remoteTime > (localTime + 5000)) {
          this.isSyncing = false;
          this.updateUI();
          const dateStr = new Date(remoteTime).toLocaleTimeString('ar-SA') + ' (' + new Date(remoteTime).toLocaleDateString('ar-SA') + ')';
          if (window.VienixStorage && typeof window.VienixStorage.showCustomModal === 'function') {
            window.VienixStorage.showCustomModal({
              title: 'تحديثات أحدث على Google Drive! 📥',
              icon: '🔄',
              content: `<p style="color:var(--text-secondary);">تم العثور على نسخة أحدث على Google Drive تم تعديلها بتاريخ <strong>${dateStr}</strong>.<br><br>هل ترغب في <strong>استيراد النسخة الأحدث من السحابة</strong> أم <strong>رفع نسختك الحالية</strong> واستبدال السحابة؟</p>`,
              confirmText: 'استيراد الأحدث من السحابة (تنزيل)',
              cancelText: 'رفع النسخة الحالية إلى السحابة',
              onConfirm: () => {
                this.pullFromDrive({ force: true, interactive: false });
              },
              onCancel: () => {
                this.syncAllToDrive({ force: true, interactive: false, manual: true });
              }
            });
          } else {
            if (confirm(`توجد نسخة أحدث على Google Drive بتاريخ ${dateStr}. هل ترغب في تنزيلها؟`)) {
              await this.pullFromDrive({ force: true, interactive: false });
            } else {
              await this.syncAllToDrive({ force: true, interactive: false, manual: true });
            }
          }
          return;
        }

        // Local is newer or equal -> Push local changes to Drive
        console.log('[VienixDrive] SmartSync: Local is up-to-date or newer -> Pushing to Drive...');
        this.isSyncing = false;
        await this.syncAllToDrive({ force: true, interactive: false, manual: true });
      } catch (err) {
        console.error('[VienixDrive] SmartSync error:', err);
        this.isSyncing = false;
        this.lastSyncError = err.message;
        this.updateUI();
        if (window.showToast) {
          window.showToast(`تعذر إتمام المزامنة الذكية: ${err.message} ⚠️`, 'error', 4000);
        }
      } finally {
        if (this.isSyncing) {
          this.isSyncing = false;
          this.updateUI();
        }
        if (queuedSyncOptions) {
          const nextOpts = queuedSyncOptions;
          queuedSyncOptions = null;
          setTimeout(() => {
            this.syncAllToDrive(nextOpts);
          }, 80);
        }
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 9. DEBOUNCED AUTO-SYNC TRIGGER
    // ─────────────────────────────────────────────────────────────
    triggerAutoSync: function () {
      if (!this.autoSyncEnabled || !this.accessToken) return;

      if (autoSyncDebounceTimer) clearTimeout(autoSyncDebounceTimer);
      autoSyncDebounceTimer = setTimeout(() => {
        if ((typeof document !== 'undefined' && document.visibilityState === 'hidden') || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
          localStorage.setItem('vienix_drive_pending_sync', 'true');
          return;
        }
        this.syncAllToDrive({ force: true, interactive: false, manual: false });
      }, 120000); // 2 minutes debounce
    },

    toggleAutoSync: function (enabled) {
      this.autoSyncEnabled = enabled;
      localStorage.setItem('vienix_drive_auto_sync', enabled ? 'true' : 'false');
      this.updateUI();
    },

    // ─────────────────────────────────────────────────────────────
    // 10. UI CONTROLLERS & BINDINGS
    // ─────────────────────────────────────────────────────────────
    updateUI: function () {
      // 1. Top bar cloud icon dot
      const dot = document.getElementById('cloud-sync-dot');
      if (dot) {
        dot.className = 'cloud-sync-status-dot';
        if (this.isSyncing) {
          dot.classList.add('status-syncing');
          dot.title = 'جارٍ المزامنة السحابية...';
        } else if (this.isAutoConnecting) {
          dot.classList.add('status-syncing');
          dot.title = 'جارٍ استعادة الاتصال بـ Google Drive تلقائياً...';
        } else if (this.lastSyncError) {
          dot.classList.add('status-error');
          dot.title = `تنبيه مزامنة Google Drive: ${this.lastSyncError}`;
        } else if (this.accessToken) {
          dot.classList.add('status-connected');
          dot.title = `متصل بـ Google Drive (${this.userProfile ? this.userProfile.name : ''})`;
        } else if (this.userProfile) {
          dot.classList.add('status-warning');
          dot.title = `Google Drive (${this.userProfile.name}) - انقر للتنشيط والمزامنة`;
        } else {
          dot.classList.add('status-disconnected');
          dot.title = 'Google Drive غير متصل (انقر للربط والمزامنة)';
        }
      }

      // 2. Settings Modal Cloud Panel
      const panel = document.getElementById('settings-panel-cloud');
      if (!panel) return;

      const isConnected = !!this.accessToken;
      const hasSavedUser = !!this.userProfile;
      const lastSyncStr = this.lastSyncTime ? this.lastSyncTime.toLocaleTimeString('ar-SA') + ' - ' + this.lastSyncTime.toLocaleDateString('ar-SA') : 'لم تتم بعد';

      panel.innerHTML = `
        <h3 class="settings-section-title">
          <svg class="ui-icon" viewBox="0 0 24 24" width="18" height="18"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"></path></svg>
          <span>المزامنة السحابية (Google Drive)</span>
        </h3>

        <!-- Connection Card -->
        <div class="cloud-account-card">
          ${(isConnected || hasSavedUser) && this.userProfile ? `
            <div class="cloud-profile-wrap">
              <img src="${this.userProfile.picture || 'assets/icons/google-drive.svg'}" class="cloud-avatar" alt="Avatar">
              <div class="cloud-profile-info">
                <span class="cloud-user-name">${this.userProfile.name}</span>
                <span class="cloud-user-email">${this.userProfile.email}</span>
                ${this.isAutoConnecting ? `
                  <span class="cloud-badge-connected" style="background:rgba(99,102,241,0.15); color:var(--accent-color, #6366f1); border:1px solid rgba(99,102,241,0.3);">🔄 جارٍ استعادة الاتصال تلقائياً...</span>
                ` : this.lastSyncError ? `
                  <span class="cloud-badge-connected" style="background:rgba(239,68,68,0.15); color:#ef4444; border:1px solid rgba(239,68,68,0.3);">⚠️ تنبيه: ${this.lastSyncError}</span>
                ` : isConnected ? `
                  <span class="cloud-badge-connected">✓ متصل ومفعل ومربوط</span>
                ` : `
                  <span class="cloud-badge-connected" style="background:rgba(245,158,11,0.15); color:#f59e0b; border:1px solid rgba(245,158,11,0.3);">⚡ في وضع الاستعداد (انقر للمزامنة)</span>
                `}
              </div>
            </div>
            <div class="cloud-card-actions" style="display:flex; gap:8px; flex-wrap:wrap;">
              <button type="button" class="btn btn-primary btn-sync-now ${this.isSyncing ? 'loading' : ''}" onclick="VienixDrive.handleCloudBtnClick()" style="flex:1;">
                ${this.isSyncing ? '🔄 جارٍ المزامنة...' : isConnected ? '🔄 مزامنة ذكية الآن' : '⚡ تنشيط ومزامنة الآن'}
              </button>
              <button type="button" class="btn btn-ghost" onclick="VienixDrive.switchAccount()" title="تسجيل الدخول بحساب Google آخر">
                تبديل الحساب
              </button>
              <button type="button" class="btn btn-ghost btn-disconnect" onclick="VienixDrive.disconnect()">
                فصل الحساب
              </button>
            </div>
          ` : `
            <div class="cloud-connect-prompt">
              <div class="cloud-drive-logo">
                <svg viewBox="0 0 87.3 78" width="40" height="36">
                  <path d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8H1l5.6 13.85z" fill="#0066da"/>
                  <path d="M43.65 25 29.9 1.2c-1.35.8-2.5 1.9-3.3 3.3l-25.6 44.35 13.75 23.8 28.9-47.65z" fill="#00ac47"/>
                  <path d="M73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.6-13.15c.8-1.4 1.25-2.95 1.25-4.55H57.4l6.9 11.95 9.25 11.8z" fill="#ea4335"/>
                  <path d="M43.65 25 57.4 1.2C56.05.4 54.5 0 52.9 0H34.4c-1.6 0-3.15.45-4.5 1.2l13.75 23.8z" fill="#00832d"/>
                  <path d="M57.4 46.9H29.9L16.15 70.7c1.35.8 2.9 1.25 4.5 1.25h52.9c1.6 0 3.15-.45 4.5-1.25L57.4 46.9z" fill="#2684fc"/>
                  <path d="M86.1 46.9c0-1.6-.45-3.15-1.25-4.55l-14.8-25.65c-.8-1.4-1.95-2.5-3.3-3.3L43.65 25l27.5 47.65 13.7-23.75c.8-1.4 1.25-2.95 1.25-2z" fill="#ffba02"/>
                </svg>
              </div>
              <div>
                <h4 style="margin:0 0 4px 0; font-size:1.02rem;">ربط حساب Google Drive الشخصي</h4>
                <p style="margin:0; font-size:0.8rem; color:var(--text-muted); line-height:1.5;">
                  احفظ نصوصك تلقائياً في مجلد <strong>Vienix Notes</strong> دون خوادم وسيطة وتكلفة صفرية.
                </p>
              </div>
            </div>
            <button type="button" class="btn btn-primary btn-google-connect" onclick="VienixDrive.connect()">
              <svg viewBox="0 0 24 24" width="18" height="18"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/></svg>
              <span>تسجيل الدخول وربط Google Drive</span>
            </button>
          `}
        </div>

        <!-- Sync Settings & Options -->
        <div class="settings-group" style="margin-top:16px;">
          <label class="settings-label">خيارات المزامنة التلقائية</label>
          <div class="settings-toggle-row">
            <span class="settings-toggle-desc">المزامنة التلقائية الهادئة في الخلفية (كل دقيقتين بعد التعديل)</span>
            <label class="settings-toggle">
              <input type="checkbox" id="s-drive-auto-sync" ${this.autoSyncEnabled ? 'checked' : ''} onchange="VienixDrive.toggleAutoSync(this.checked)">
              <span class="settings-toggle-slider"></span>
            </label>
          </div>
        </div>

        <!-- Direct Push & Pull Controls -->
        ${(isConnected || hasSavedUser) ? `
          <div class="settings-group">
            <label class="settings-label">التحكم اليدوي المباشر في المزامنة</label>
            <p class="settings-hint">يمكنك فرض رفع مساحة العمل وتحديث السحابة الآن، أو استيراد ملفات السحابة وتحديث الجهاز.</p>
            <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:8px;">
              <button type="button" class="btn btn-primary" onclick="VienixDrive.syncAllToDrive({ force: true, interactive: true })" style="flex:1; display:flex; align-items:center; justify-content:center; gap:8px;">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>
                <span>رفع وتحديث السحابة الآن (Push)</span>
              </button>
              <button type="button" class="settings-action-btn" onclick="VienixDrive.pullFromDrive({ force: false, interactive: true })" style="margin:0; flex:1;">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
                <span>استيراد من Drive (Pull)</span>
              </button>
            </div>
            <p style="font-size:0.75rem; color:var(--text-muted); margin-top:10px;">
              آخر مزامنة ناجحة: <strong style="color:var(--text-primary);">${lastSyncStr}</strong>
            </p>
          </div>
        ` : ''}
      `;
    }
  };

  // Expose globally
  window.VienixDrive = VienixDrive;

  // Auto-init
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => VienixDrive.init());
  } else {
    VienixDrive.init();
  }

})();
