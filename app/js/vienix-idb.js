/**
 * ============================================================================
 * Vienix Markdown Editor - IndexedDB Next-Gen Storage Adapter (Phase 1)
 * ============================================================================
 * Features:
 *  1. Virtually unlimited storage capacity (Gigabytes vs 5MB in LocalStorage)
 *  2. Transparent zero-config migration from LocalStorage on first launch
 *  3. In-memory synchronized cache for 0ms synchronous editor reads
 *  4. Non-blocking asynchronous writes that never freeze the main thread
 *  5. Full backward compatibility with existing getStored & safeSaveToStorage
 * ============================================================================
 */

(function () {
  'use strict';

  const DB_NAME = 'vienix_workspace_db';
  const DB_VERSION = 1;
  const STORE_NAME = 'keyval';

  const VienixIDB = {
    db: null,
    isReady: false,
    memoryCache: {},
    initPromise: null,

    // ─────────────────────────────────────────────────────────────
    // 1. OPEN DATABASE
    // ─────────────────────────────────────────────────────────────
    openDB: function () {
      if (this.initPromise) return this.initPromise;

      this.initPromise = new Promise((resolve, reject) => {
        if (!window.indexedDB) {
          console.warn('[VienixIDB] IndexedDB is not supported in this browser. Falling back to localStorage.');
          this.hydrateFromLocalStorage();
          this.isReady = true;
          return resolve(false);
        }

        const request = window.indexedDB.open(DB_NAME, DB_VERSION);

        request.onupgradeneeded = (event) => {
          const db = event.target.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };

        request.onsuccess = async (event) => {
          this.db = event.target.result;
          this.isReady = true;

          // Hydrate memory cache from IndexedDB
          await this.hydrateMemoryCache();

          // Check and perform auto-migration from localStorage if needed
          await this.autoMigrateFromLocalStorage();

          // Safely offload duplicate/heavy legacy keys from 5MB localStorage once verified in IndexedDB
          await this.cleanupRedundantLocalStorage();

          // Cache browser storage quota estimate & refresh status bar if already mounted
          await this.estimateQuota();
          if (window.VienixStorage && typeof window.VienixStorage.updateStatusMeter === 'function') {
            window.VienixStorage.updateStatusMeter();
          }

          resolve(true);
        };

        request.onerror = (event) => {
          console.error('[VienixIDB] IndexedDB open error:', event.target.error);
          this.hydrateFromLocalStorage();
          this.isReady = true;
          resolve(false);
        };
      });

      return this.initPromise;
    },

    // ─────────────────────────────────────────────────────────────
    // 2. CACHE HYDRATION (0ms Sync Access)
    // ─────────────────────────────────────────────────────────────
    hydrateMemoryCache: function () {
      return new Promise((resolve) => {
        if (!this.db) {
          this.hydrateFromLocalStorage();
          return resolve();
        }

        try {
          const transaction = this.db.transaction([STORE_NAME], 'readonly');
          const store = transaction.objectStore(STORE_NAME);
          const cursorRequest = store.openCursor();

          cursorRequest.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
              this.memoryCache[cursor.key] = cursor.value;
              cursor.continue();
            } else {
              // Preserve authoritative IndexedDB keys (including folders/chambers >= 50KB)
              if (sessionStorage.getItem('vienix_just_restored')) {
                sessionStorage.removeItem('vienix_just_restored');
              } else {
                // Normal path: merge localStorage only for keys missing in IDB
                this.hydrateFromLocalStorage();
              }
              resolve();
            }
          };

          cursorRequest.onerror = () => {
            this.hydrateFromLocalStorage();
            resolve();
          };
        } catch (err) {
          this.hydrateFromLocalStorage();
          resolve();
        }
      });
    },

    hydrateFromLocalStorage: function () {
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && (key.startsWith('vienix_') || key.startsWith('yaser_'))) {
            if (this.memoryCache[key] === undefined) {
              this.memoryCache[key] = localStorage.getItem(key);
            }
          }
        }
      } catch (e) {}
    },

    // ─────────────────────────────────────────────────────────────
    // 3. TRANSPARENT MIGRATION FROM LOCALSTORAGE
    // ─────────────────────────────────────────────────────────────
    autoMigrateFromLocalStorage: async function () {
      const MIGRATION_FLAG = 'vienix_idb_migrated_v1';
      if (this.memoryCache[MIGRATION_FLAG] === 'true' || localStorage.getItem(MIGRATION_FLAG) === 'true') {
        return; // Already migrated
      }

      console.info('[VienixIDB] Performing one-time transparent migration from localStorage to IndexedDB...');
      let migratedKeys = 0;

      try {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && (key.startsWith('vienix_') || key.startsWith('yaser_'))) {
            // Never clobber authoritative keys already hydrated from IndexedDB
            if (this.memoryCache[key] !== undefined && this.memoryCache[key] !== null) {
              continue;
            }
            const val = localStorage.getItem(key);
            if (val !== null) {
              this.memoryCache[key] = val;
              await this.set(key, val);
              migratedKeys++;
            }
          }
        }

        // Set migration flag
        this.memoryCache[MIGRATION_FLAG] = 'true';
        await this.set(MIGRATION_FLAG, 'true');
        try { localStorage.setItem(MIGRATION_FLAG, 'true'); } catch (e) {}

        console.info(`[VienixIDB] Migration completed successfully: ${migratedKeys} items saved to IndexedDB.`);
      } catch (err) {
        console.warn('[VienixIDB] Migration warning:', err);
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 4. CORE ASYNC OPERATIONS
    // ─────────────────────────────────────────────────────────────
    get: function (key) {
      if (this.memoryCache[key] !== undefined) {
        return Promise.resolve(this.memoryCache[key]);
      }

      return new Promise((resolve) => {
        if (!this.db) {
          const fallback = localStorage.getItem(key);
          return resolve(fallback);
        }

        try {
          const tx = this.db.transaction([STORE_NAME], 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const req = store.get(key);

          req.onsuccess = () => {
            const val = req.result !== undefined ? req.result : localStorage.getItem(key);
            if (val !== undefined && val !== null) {
              this.memoryCache[key] = val;
            }
            resolve(val);
          };

          req.onerror = () => {
            resolve(localStorage.getItem(key));
          };
        } catch (e) {
          resolve(localStorage.getItem(key));
        }
      });
    },

    set: function (key, value) {
      // 1. Instant sync update in memory cache
      this.memoryCache[key] = value;

      // 2. Async persistent write into IndexedDB
      return new Promise((resolve) => {
        const isHistoryKey = typeof key === 'string' && key.startsWith('vienix_history_');

        if (!this.db) {
          if (!isHistoryKey) {
            try { localStorage.setItem(key, value); } catch (e) {}
          }
          return resolve(true);
        }

        try {
          const tx = this.db.transaction([STORE_NAME], 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          store.put(value, key);

          tx.oncomplete = () => {
            // Keep lightweight settings and core chambers (1..7) in localStorage for dual-layer safety,
            // while keeping overflow chambers (>=8), duplicate yaser_ keys, and large payloads strictly in IDB
            // to prevent 5MB localStorage quota exhaustion from blocking folder/settings saves on mobile.
            try {
              const isOverflowChamberKey = /^(?:vienix|yaser)_chamber_(?:meta_)?(\d+)$/.test(key) &&
                parseInt(key.match(/(\d+)$/)[1], 10) >= 8;
              const isDuplicateLegacy = /^yaser_(?:chamber_|md_content)/.test(key);
              const isImageOrAttachment = typeof key === 'string' && (key.startsWith('vienix_image_') || key.startsWith('vienix_attachment_'));
              const sizeThreshold = (typeof key === 'string' && key.startsWith('vienix_folder_files_')) ? 35000 : 40000;
              if (!isHistoryKey && !isOverflowChamberKey && !isDuplicateLegacy && !isImageOrAttachment && typeof value === 'string' && value.length < sizeThreshold) {
                localStorage.setItem(key, value);
              } else if (isOverflowChamberKey || isDuplicateLegacy || isImageOrAttachment || (typeof value === 'string' && value.length >= sizeThreshold)) {
                try { localStorage.removeItem(key); } catch (_) {}
              }
            } catch (quotaErr) {}
            resolve(true);
          };

          tx.onerror = (e) => {
            console.warn('[VienixIDB] Write error:', e.target.error);
            if (!isHistoryKey) {
              try { localStorage.setItem(key, value); } catch (q) {}
            }
            resolve(false);
          };
        } catch (e) {
          if (!isHistoryKey) {
            try { localStorage.setItem(key, value); } catch (q) {}
          }
          resolve(false);
        }
      });
    },

    remove: function (key) {
      delete this.memoryCache[key];
      return new Promise((resolve) => {
        try { localStorage.removeItem(key); } catch (e) {}
        if (!this.db) return resolve();

        try {
          const tx = this.db.transaction([STORE_NAME], 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          store.delete(key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (e) {
          resolve();
        }
      });
    },

    setBatch: function (entries) {
      if (!Array.isArray(entries) || entries.length === 0) return Promise.resolve(true);
      entries.forEach(([k, v]) => {
        if (k !== undefined && v !== undefined && v !== null) {
          this.memoryCache[k] = v;
        }
      });
      if (!this.db) return Promise.resolve(true);
      return new Promise((resolve) => {
        try {
          const tx = this.db.transaction([STORE_NAME], 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          entries.forEach(([k, v]) => {
            if (k !== undefined && v !== undefined && v !== null) {
              store.put(v, k);
            }
          });
          tx.oncomplete = () => resolve(true);
          tx.onerror = (e) => {
            console.warn('[VienixIDB] Batch write error:', e.target && e.target.error);
            resolve(false);
          };
        } catch (e) {
          console.warn('[VienixIDB] Batch write exception:', e);
          resolve(false);
        }
      });
    },

    removeBatch: function (keys) {
      if (!Array.isArray(keys) || keys.length === 0) return Promise.resolve(true);
      keys.forEach((k) => {
        delete this.memoryCache[k];
        try { localStorage.removeItem(k); } catch (e) {}
      });
      if (!this.db) return Promise.resolve(true);
      return new Promise((resolve) => {
        try {
          const tx = this.db.transaction([STORE_NAME], 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          keys.forEach((k) => {
            if (k) store.delete(k);
          });
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (e) {
          resolve(false);
        }
      });
    },

    clear: function () {
      this.memoryCache = {};
      return new Promise((resolve) => {
        if (!this.db) return resolve();
        try {
          const tx = this.db.transaction([STORE_NAME], 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          store.clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (e) {
          resolve();
        }
      });
    },

    getAll: function () {
      return new Promise((resolve) => {
        const result = Object.assign({}, this.memoryCache);

        if (!this.db) return resolve(result);

        try {
          const tx = this.db.transaction([STORE_NAME], 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const req = store.openCursor();

          req.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
              result[cursor.key] = cursor.value;
              cursor.continue();
            } else {
              resolve(result);
            }
          };

          req.onerror = () => resolve(result);
        } catch (e) {
          resolve(result);
        }
      });
    },

    // ─────────────────────────────────────────────────────────────
    // 5. SYNCHRONOUS BRIDGES FOR RTLMD.JS
    // ─────────────────────────────────────────────────────────────
    getSync: function (key, legacyKey) {
      if (this.memoryCache[key] !== undefined && this.memoryCache[key] !== null) {
        return this.memoryCache[key];
      }
      if (legacyKey && this.memoryCache[legacyKey] !== undefined && this.memoryCache[legacyKey] !== null) {
        return this.memoryCache[legacyKey];
      }
      try {
        const val = localStorage.getItem(key);
        if (val !== null) {
          this.memoryCache[key] = val;
          return val;
        }
        if (legacyKey) {
          const legVal = localStorage.getItem(legacyKey);
          if (legVal !== null) {
            this.memoryCache[legacyKey] = legVal;
            return legVal;
          }
        }
      } catch (e) {}
      return null;
    },

    setSync: function (key, value) {
      // 1. Instant update in memory cache
      this.memoryCache[key] = value;

      // 2. Non-blocking asynchronous persist to IndexedDB
      this.set(key, value);

      // 3. Trigger live status meter update if available
      if (window.VienixStorage && typeof window.VienixStorage.updateStatusMeterDebounced === 'function') {
        window.VienixStorage.updateStatusMeterDebounced();
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 6. STORAGE QUOTA ESTIMATION & SAFE LOCALSTORAGE OFFLOAD
    // ─────────────────────────────────────────────────────────────
    quotaEstimate: null,

    getRedundantLocalStorageCandidates: function () {
      const candidates = [];
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (!key || (!key.startsWith('vienix_') && !key.startsWith('yaser_'))) continue;
          if (key.startsWith('vienix_drive_') || key.startsWith('vienix_google_') || key === 'vienix_idb_migrated_v1' || key === 'vienix_app_initialized') {
            continue;
          }
          const val = localStorage.getItem(key) || '';
          const mCh = key.match(/^(?:vienix|yaser)_chamber_(?:meta_)?(\d+)$/);
          const isOverflowCh = !!(mCh && parseInt(mCh[1], 10) >= 8);
          const isDupYaser = /^yaser_(?:chamber_(?:meta_)?\d+|md_content)$/.test(key);
          const isHistOrMedia = key.startsWith('vienix_history_') || key.startsWith('vienix_image_') || key.startsWith('vienix_attachment_');
          const isLargeFolder = key.startsWith('vienix_folder_files_') && val.length >= 35000;
          const isHeavyPayload = val.length >= 40000;
          if (isOverflowCh || isDupYaser || isHistOrMedia || isLargeFolder || isHeavyPayload) {
            candidates.push({ key, val, chars: key.length + val.length });
          }
        }
      } catch (e) {}
      return candidates;
    },

    cleanupRedundantLocalStorage: async function () {
      if (!this.db || !this.isReady) return { cleanedCount: 0, freedBytes: 0 };
      const migrated = this.memoryCache['vienix_idb_migrated_v1'] === 'true' || localStorage.getItem('vienix_idb_migrated_v1') === 'true';
      if (!migrated) return { cleanedCount: 0, freedBytes: 0 };

      const candidates = this.getRedundantLocalStorageCandidates();
      if (candidates.length === 0) return { cleanedCount: 0, freedBytes: 0 };

      let cleanedCount = 0;
      let freedChars = 0;

      try {
        await new Promise((resolve) => {
          const tx = this.db.transaction([STORE_NAME], 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const confirmedKeys = [];

          candidates.forEach(({ key, val }) => {
            const getReq = store.get(key);
            getReq.onsuccess = () => {
              const idbVal = getReq.result;
              const isEmptyInIdb = idbVal === undefined || idbVal === null ||
                (typeof idbVal === 'string' && idbVal.trim() === '' && val.trim() !== '');
              if (isEmptyInIdb) {
                // Ensure the data is safely stored in IndexedDB before ever removing from localStorage
                const canonicalKey = key.startsWith('yaser_') ? key.replace(/^yaser_/, 'vienix_') : key;
                if (canonicalKey !== key) {
                  const canonReq = store.get(canonicalKey);
                  canonReq.onsuccess = () => {
                    if (canonReq.result === undefined || canonReq.result === null) {
                      store.put(val, canonicalKey);
                      this.memoryCache[canonicalKey] = val;
                    }
                    store.put(val, key);
                    this.memoryCache[key] = val;
                    confirmedKeys.push(key);
                  };
                  canonReq.onerror = () => {
                    store.put(val, key);
                    this.memoryCache[key] = val;
                    confirmedKeys.push(key);
                  };
                } else {
                  store.put(val, key);
                  this.memoryCache[key] = val;
                  confirmedKeys.push(key);
                }
              } else {
                confirmedKeys.push(key);
              }
            };
          });

          tx.oncomplete = () => {
            confirmedKeys.forEach((k) => {
              try {
                const v = localStorage.getItem(k);
                freedChars += k.length + (v ? v.length : 0);
                localStorage.removeItem(k);
                cleanedCount++;
              } catch (_) {}
            });
            resolve();
          };
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch (e) {
        console.warn('[VienixIDB] Safe localStorage cleanup warning:', e);
      }

      if (cleanedCount > 0) {
        console.info(`[VienixIDB] Offloaded ${cleanedCount} heavy/duplicate keys from localStorage safely (${((freedChars * 2) / 1024).toFixed(1)} KB freed in LS).`);
      }
      return { cleanedCount, freedBytes: freedChars * 2 };
    },

    estimateQuota: async function () {
      if (navigator.storage && navigator.storage.estimate) {
        try {
          const est = await navigator.storage.estimate();
          const usageBytes = est.usage || 0;
          const quotaBytes = est.quota || 0;
          const summary = {
            usageBytes,
            quotaBytes,
            usageMB: (usageBytes / (1024 * 1024)).toFixed(2),
            quotaMB: (quotaBytes / (1024 * 1024)).toFixed(0),
            quotaGB: (quotaBytes / (1024 * 1024 * 1024)).toFixed(1),
            percent: quotaBytes > 0 ? Math.min(100, Math.round((usageBytes / quotaBytes) * 100)) : 0
          };
          this.quotaEstimate = summary;
          return summary;
        } catch (e) {}
      }
      return null;
    }
  };

  // Expose globally
  window.VienixIDB = VienixIDB;

  // Immediate synchronous cache hydration from localStorage so memoryCache is never empty
  VienixIDB.hydrateFromLocalStorage();

  // Immediate database bootstrap
  VienixIDB.openDB();

  // ============================================================================
  // Vienix Image Attachment & Reference Vault (Clean Markdown Image Engine)
  // ============================================================================
  const VienixImages = {
    // توليد معرّف فريد وموجز لمرفق الصورة
    generateId: function () {
      const timestamp = Date.now().toString(36);
      const rand = Math.random().toString(36).substring(2, 6);
      return `img_${timestamp}_${rand}`;
    },

    // حفظ الصورة في قاعدة بيانات IndexedDB واسترجاع المعرف الفريد
    saveImage: function (dataUrl, explicitId) {
      if (!dataUrl || typeof dataUrl !== 'string') return null;
      const id = explicitId || this.generateId();
      const storageKey = `vienix_image_${id}`;
      if (window.VienixIDB && typeof window.VienixIDB.setSync === 'function') {
        window.VienixIDB.setSync(storageKey, dataUrl);
      } else {
        try { localStorage.setItem(storageKey, dataUrl); } catch (e) {}
      }
      return id;
    },

    // جلب مسار الصورة الحقيقي (Data URL) عبر المعرف
    getImage: function (idOrUri) {
      if (!idOrUri || typeof idOrUri !== 'string') return null;
      const cleanId = idOrUri.replace(/^vienix-(?:img|image):\/\//i, '').trim();
      if (!cleanId) return null;
      const storageKey = `vienix_image_${cleanId}`;
      let val = null;
      if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
        val = window.VienixIDB.getSync(storageKey);
      }
      if (!val) {
        try { val = localStorage.getItem(storageKey); } catch (e) {}
      }
      return val;
    },

    // التحقق مما إذا كان الرابط يمثل مسار صورة خاص بفينيكس
    isVienixImageUri: function (uri) {
      return typeof uri === 'string' && /^vienix-(?:img|image):\/\//i.test(uri);
    },

    // تحويل أي كود Base64 مدمج داخل نص الماركداون إلى وسوم فينيكس النظيفة والمختصرة
    cleanseMarkdownImages: function (markdownText) {
      if (!markdownText || typeof markdownText !== 'string') return markdownText;
      if (!markdownText.includes('data:image/')) return markdownText;

      // 1. صيغة الماركداون القياسية: ![alt](data:image/...) أو ![alt|300px](data:image/...)
      const mdImgRegex = /!\[([^\]]*)\]\((data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+)\)/g;
      let cleaned = markdownText.replace(mdImgRegex, (match, altText, dataUrl) => {
        const id = this.saveImage(dataUrl);
        return `![${altText || 'صورة'}](vienix-img://${id})`;
      });

      // 2. صيغة وسوم HTML: <img ... src="data:image/..." ...>
      const htmlImgRegex = /<img\s+([^>]*?)src=["'](data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+)["']([^>]*?)>/gi;
      cleaned = cleaned.replace(htmlImgRegex, (match, prefix, dataUrl, suffix) => {
        const id = this.saveImage(dataUrl);
        return `<img ${prefix}src="vienix-img://${id}" data-attachment-id="${id}"${suffix}>`;
      });

      return cleaned;
    },

    // تجهيز نص الماركداون للتصدير الخارجي لضمان توافقه التام مع برامج الماركداون الأخرى
    // يحافظ على متن المستند نظيفاً بصيغة المراجع ![alt][id] ويضع تعريفات Base64 في ذيل الملف
    prepareForExport: function (markdownText) {
      if (!markdownText || typeof markdownText !== 'string') return markdownText;
      const uriRegex = /!\[([^\]]*)\]\(vienix-(?:img|image):\/\/([a-zA-Z0-9_-]+)\)/g;
      const attachments = new Map();

      const textWithRefs = markdownText.replace(uriRegex, (match, altText, id) => {
        const dataUrl = this.getImage(id);
        if (dataUrl) {
          attachments.set(id, dataUrl);
          return `![${altText || 'صورة'}][${id}]`;
        }
        return match;
      });

      if (attachments.size === 0) return markdownText;

      let appendix = '\n\n<!-- مرفقات الصور المضمنة (Vienix Attachments) -->\n';
      attachments.forEach((dataUrl, id) => {
        appendix += `[${id}]: ${dataUrl}\n`;
      });

      return textWithRefs + appendix;
    }
  };

  // Expose VienixImages globally
  window.VienixImages = VienixImages;

})();
