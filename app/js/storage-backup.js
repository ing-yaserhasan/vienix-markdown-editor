/**
 * ============================================================================
 * Vienix Markdown Editor - Storage Health Monitor & Full Workspace Backup
 * Phase 0: Local-First Protection Engine
 * ============================================================================
 * Features:
 *  1. Live LocalStorage Health Monitor (Status Bar + Settings Tab)
 *  2. Base64 Media & Chambers Deep Analytics
 *  3. Full Workspace JSON Backup (Chambers, Folders, Files, Settings, Overrides)
 *  4. Full Workspace JSON Restore with Validation & Preview Modal
 *  5. Silent Quota Exceeded Shield & Immediate Safety Alerts
 * ============================================================================
 */

(function () {
  'use strict';

  // Standard safe limit for browser localStorage (5MB = ~5,242,880 UTF-16 code units)
  const STORAGE_LIMIT_BYTES = 5 * 1024 * 1024;
  let updateDebounceTimer = null;

  const VienixStorage = {
    limitBytes: STORAGE_LIMIT_BYTES,

    // ─────────────────────────────────────────────────────────────
    // 1. STORAGE METRICS & ANALYTICS (Dual IndexedDB + LocalStorage)
    // ─────────────────────────────────────────────────────────────
    _quotaRefreshTriggered: false,

    getStats: function () {
      let totalChars = 0;
      let chambersChars = 0;
      let imagesChars = 0;
      let foldersChars = 0;
      let settingsChars = 0;
      let historyChars = 0;
      let otherChars = 0;
      let lsChars = 0;
      let imageCount = 0;
      let activeChambersCount = 0;

      const imageRegex = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;

      try {
        const keySet = new Set();
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k) {
            keySet.add(k);
            const lsVal = localStorage.getItem(k) || '';
            lsChars += k.length + lsVal.length;
          }
        }
        if (window.VienixIDB && window.VienixIDB.memoryCache) {
          Object.keys(window.VienixIDB.memoryCache).forEach(k => keySet.add(k));
        }

        keySet.forEach(key => {
          let val = '';
          if (window.VienixIDB && window.VienixIDB.memoryCache && window.VienixIDB.memoryCache[key] !== undefined) {
            val = window.VienixIDB.memoryCache[key] || '';
          } else {
            val = localStorage.getItem(key) || '';
          }
          if (typeof val !== 'string') {
            try { val = typeof val === 'object' ? JSON.stringify(val) : String(val || ''); } catch (_) { val = String(val || ''); }
          }
          const itemChars = key.length + val.length;
          totalChars += itemChars;

          // Categorization
          if (key.startsWith('vienix_image_') || key.startsWith('vienix_attachment_')) {
            imagesChars += itemChars;
            imageCount++;
          } else if (key.startsWith('vienix_history_')) {
            historyChars += itemChars;
          } else if (key.includes('chamber') || key.includes('md_content')) {
            chambersChars += itemChars;
            if (val.trim().length > 0 && !key.includes('meta')) {
              activeChambersCount++;
            }
            const imgMatches = val.match(imageRegex);
            if (imgMatches) {
              imageCount += imgMatches.length;
              imgMatches.forEach(match => {
                imagesChars += match.length;
              });
            }
          } else if (key.includes('folder') || key.includes('explorer')) {
            foldersChars += itemChars;
          } else if (key.includes('settings') || key.includes('theme') || key.includes('sync_scroll')) {
            settingsChars += itemChars;
          } else {
            otherChars += itemChars;
          }
        });
      } catch (err) {
        console.warn('[VienixStorage] Error reading storage:', err);
      }

      // In UTF-16 DOM storage, each character is 2 bytes in memory
      const totalBytes = totalChars * 2;
      const chambersBytes = chambersChars * 2;
      const imagesBytes = imagesChars * 2;
      const foldersBytes = foldersChars * 2;
      const historyBytes = historyChars * 2;
      const settingsBytes = settingsChars * 2;
      const otherBytes = otherChars * 2;
      const lsBytes = lsChars * 2;

      const lsPercent = Math.min(100, Math.round((lsBytes / STORAGE_LIMIT_BYTES) * 100));
      const idbReady = !!(window.VienixIDB && window.VienixIDB.isReady && window.VienixIDB.db);
      const quotaEst = (window.VienixIDB && window.VienixIDB.quotaEstimate) ? window.VienixIDB.quotaEstimate : null;

      let percent = lsPercent;
      if (idbReady) {
        if (quotaEst && quotaEst.quotaBytes > 0) {
          percent = Math.min(100, Math.round((Math.max(totalBytes, quotaEst.usageBytes || 0) / quotaEst.quotaBytes) * 100));
        } else {
          percent = 1;
        }
      }

      let status = 'safe';
      if (percent >= 90) {
        status = 'danger';
      } else if (percent >= 70) {
        status = 'warning';
      }

      return {
        totalChars,
        totalBytes,
        totalMB: (totalBytes / (1024 * 1024)).toFixed(2),
        limitMB: (STORAGE_LIMIT_BYTES / (1024 * 1024)).toFixed(1),
        percent,
        status,
        idbReady,
        quotaEstimate: quotaEst,
        lsBytes,
        lsMB: (lsBytes / (1024 * 1024)).toFixed(2),
        lsPercent,
        imageCount,
        activeChambersCount,
        breakdown: {
          chambersBytes,
          chambersMB: (chambersBytes / (1024 * 1024)).toFixed(2),
          imagesBytes,
          imagesMB: (imagesBytes / (1024 * 1024)).toFixed(2),
          foldersBytes,
          foldersKB: (foldersBytes / 1024).toFixed(1),
          historyBytes,
          historyMB: (historyBytes / (1024 * 1024)).toFixed(2),
          settingsBytes,
          settingsKB: (settingsBytes / 1024).toFixed(1),
          otherBytes,
          otherKB: (otherBytes / 1024).toFixed(1)
        }
      };
    },

    // ─────────────────────────────────────────────────────────────
    // 2. STATUS BAR LIVE MONITOR
    // ─────────────────────────────────────────────────────────────
    updateStatusMeter: function () {
      const el = document.getElementById('stat-storage-item');
      if (!el) return;

      const stats = this.getStats();
      if (stats.idbReady && !stats.quotaEstimate && !this._quotaRefreshTriggered && window.VienixIDB && typeof window.VienixIDB.estimateQuota === 'function') {
        this._quotaRefreshTriggered = true;
        window.VienixIDB.estimateQuota().then((est) => {
          if (est) this.updateStatusMeter();
        }).catch(() => {});
      }

      const textEl = document.getElementById('stat-storage-text');
      const badgeClass = `status-storage-${stats.status}`;

      el.classList.remove('status-storage-safe', 'status-storage-warning', 'status-storage-danger');
      el.classList.add(badgeClass);

      let statusIcon = stats.idbReady ? '⚡' : '📊';
      if (stats.status === 'danger') statusIcon = '🚨';
      else if (stats.status === 'warning') statusIcon = '⚠️';

      if (textEl) {
        if (stats.idbReady) {
          const capLabel = (stats.quotaEstimate && Number(stats.quotaEstimate.quotaGB) > 0)
            ? ` / ${stats.quotaEstimate.quotaGB} GB`
            : ' (IndexedDB)';
          const stateLabel = stats.status === 'safe' ? 'آمن' : `${stats.percent}%`;
          textEl.textContent = `${statusIcon} الذاكرة: ${stats.totalMB} MB${capLabel} • ${stateLabel}`;
        } else {
          textEl.textContent = `${statusIcon} الذاكرة: ${stats.totalMB} / ${stats.limitMB} MB (${stats.percent}%)`;
        }
      }

      if (stats.idbReady) {
        const capInfo = stats.quotaEstimate ? `من أصل ${stats.quotaEstimate.quotaGB} GB متاحة` : 'سعة متصفح واسعة';
        el.title = `قاعدة البيانات المحلية (IndexedDB): ${stats.totalMB} MB (${capInfo}).\n` +
          `• الحجرات والنصوص: ${stats.breakdown.chambersMB} MB\n` +
          `• الصور المضمنة (${stats.imageCount}): ${stats.breakdown.imagesMB} MB\n` +
          `• سجلات التراجع المحفوظة: ${stats.breakdown.historyMB} MB\n` +
          `• الذاكرة الاحتياطية السريعة (LocalStorage): ${stats.lsMB} / ${stats.limitMB} MB (${stats.lsPercent}%)\n` +
          `انقر لفتح إدارة التخزين وتنظيف البقايا.`;
      } else {
        el.title = `استهلاك الذاكرة المحلية (LocalStorage): ${stats.percent}% (${stats.totalMB} MB مستخدم من أصل ${stats.limitMB} MB).\n` +
          `• الحجرات: ${stats.breakdown.chambersMB} MB\n` +
          `• الصور المضمنة (${stats.imageCount}): ${stats.breakdown.imagesMB} MB\n` +
          `انقر لفتح إدارة البيانات والنسخ الاحتياطي.`;
      }

      this.updateSettingsUI(stats);
    },

    updateStatusMeterDebounced: function () {
      if (updateDebounceTimer) clearTimeout(updateDebounceTimer);
      updateDebounceTimer = setTimeout(() => {
        this.updateStatusMeter();
      }, 400);
    },

    // ─────────────────────────────────────────────────────────────
    // 3. SETTINGS MODAL STORAGE PANEL ENHANCEMENT
    // ─────────────────────────────────────────────────────────────
    updateSettingsUI: function (optionalStats) {
      const stats = optionalStats || this.getStats();
      const container = document.getElementById('s-storage-interactive-box');
      if (!container) return;

      let statusLabel = stats.idbReady ? 'حالة آمنة ومستقرة (IndexedDB نشط)' : 'حالة آمنة ومستقرة';
      let statusColor = '#10b981';
      let statusDesc = stats.idbReady
        ? 'يتم حفظ كافة الحجرات والملفات والصور في قاعدة IndexedDB المحلية الفائقة دون التقيد بحد الـ 5MB.'
        : 'المساحة المستخدمة ضمن الحدود الطبيعية لمتصفحك.';

      if (stats.status === 'warning') {
        statusLabel = 'تحذير: استهلاك مرتفع لمساحة المتصفح (70%+)';
        statusColor = '#f59e0b';
        statusDesc = 'يُنصح بتشغيل أداة تنظيف البقايا وتصدير نسخة احتياطية دورية.';
      } else if (stats.status === 'danger') {
        statusLabel = 'تحذير حرج: مساحة المتصفح تقترب من الامتلاء (90%+)';
        statusColor = '#ef4444';
        statusDesc = 'المساحة المتبقية ضيقة! صدّر نسخة احتياطية واستخدم أداة تحرير المساحة فوراً.';
      }

      const idbCapLabel = (stats.idbReady && stats.quotaEstimate && Number(stats.quotaEstimate.quotaGB) > 0)
        ? `${stats.quotaEstimate.quotaGB} GB`
        : (stats.idbReady ? 'سعة متصفح واسعة' : `${stats.limitMB} MB`);

      const lsBarColor = stats.lsPercent >= 90 ? '#ef4444' : (stats.lsPercent >= 70 ? '#f59e0b' : '#10b981');

      container.innerHTML = `
        <div class="storage-meter-head">
          <div class="storage-meter-title-wrap">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <span class="storage-meter-badge" style="background:${statusColor}20; color:${statusColor}; border:1px solid ${statusColor}40;">
                ${stats.status === 'danger' ? '🚨' : stats.status === 'warning' ? '⚠️' : '🟢'} ${statusLabel}
              </span>
              ${stats.idbReady ? `
                <span class="storage-meter-badge" style="background:rgba(99, 102, 241, 0.14); color:var(--accent-color, #6366f1); border:1px solid rgba(99, 102, 241, 0.35);">
                  ⚡ IndexedDB + LocalStorage
                </span>
              ` : ''}
            </div>
            <span class="storage-meter-numbers">
              <strong>${stats.totalMB} MB</strong> من أصل <strong>${idbCapLabel}</strong> ${stats.idbReady && stats.status === 'safe' ? '(آمن)' : `(${stats.percent}%)`}
            </span>
          </div>
          <p class="storage-meter-subdesc">${statusDesc}</p>
        </div>

        <div class="storage-progress-track">
          <div class="storage-progress-bar" style="width: ${Math.max(stats.idbReady ? 2 : 0, stats.percent)}%; background: ${statusColor};"></div>
        </div>

        ${stats.idbReady ? `
          <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; font-size:0.78rem; color:var(--text-secondary); background:var(--bg-surface, #ffffff); border:1px solid var(--border-color, #e2e8f0); border-radius:8px; padding:8px 12px; margin-bottom:14px;">
            <span>🔒 الذاكرة الاحتياطية السريعة (LocalStorage الفعلي):</span>
            <strong style="color:${lsBarColor};">${stats.lsMB} / ${stats.limitMB} MB (${stats.lsPercent}%)</strong>
          </div>
        ` : ''}

        <div class="storage-breakdown-grid">
          <div class="storage-breakdown-card">
            <div class="storage-breakdown-icon">📝</div>
            <div class="storage-breakdown-info">
              <span class="storage-breakdown-name">نصوص الحجرات (${stats.activeChambersCount})</span>
              <span class="storage-breakdown-val">${stats.breakdown.chambersMB} MB</span>
            </div>
          </div>

          <div class="storage-breakdown-card">
            <div class="storage-breakdown-icon">🖼️</div>
            <div class="storage-breakdown-info">
              <span class="storage-breakdown-name">الصور المضمنة (${stats.imageCount})</span>
              <span class="storage-breakdown-val">${stats.breakdown.imagesMB} MB</span>
            </div>
          </div>

          <div class="storage-breakdown-card">
            <div class="storage-breakdown-icon">📁</div>
            <div class="storage-breakdown-info">
              <span class="storage-breakdown-name">المجلدات والشجرة</span>
              <span class="storage-breakdown-val">${stats.breakdown.foldersKB} KB</span>
            </div>
          </div>

          <div class="storage-breakdown-card">
            <div class="storage-breakdown-icon">🕒</div>
            <div class="storage-breakdown-info">
              <span class="storage-breakdown-name">التراجع والإعدادات</span>
              <span class="storage-breakdown-val">${((stats.breakdown.historyBytes + stats.breakdown.settingsBytes) / (1024 * 1024)).toFixed(2)} MB</span>
            </div>
          </div>
        </div>
      `;

      const cleanupSummaryEl = document.getElementById('s-storage-cleanup-summary');
      if (cleanupSummaryEl && typeof this.analyzeCleanupSavings === 'function') {
        const analysis = this.analyzeCleanupSavings();
        if (!analysis.hasAnythingToClean) {
          cleanupSummaryEl.textContent = 'بيئة التخزين نظيفة حالياً — لا توجد صور أو بقايا غير مستخدمة.';
        } else {
          const parts = [];
          if (analysis.orphanImages.length > 0) parts.push(`${analysis.orphanImages.length} صورة غير مستخدمة`);
          if (analysis.orphanHistories.length + analysis.trimHistories.length > 0) {
            parts.push(`${analysis.orphanHistories.length + analysis.trimHistories.length} سجل تراجع قديم`);
          }
          if (analysis.lsCandidates.length > 0) parts.push(`${analysis.lsCandidates.length} نسخة مكررة بـ localStorage`);
          cleanupSummaryEl.textContent = `يمكن تحرير ${analysis.totalReclaimableMB} MB (${parts.join(' • ')}) دون المساس بأي ملف أو صورة مستخدمة.`;
        }
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 4. FULL WORKSPACE BACKUP (.JSON)
    // ─────────────────────────────────────────────────────────────
    exportBackup: function () {
      const timestamp = new Date().toISOString();
      const dateFormatted = new Date().toLocaleString('ar-SA', {
        dateStyle: 'full',
        timeStyle: 'short'
      });

      // 1. Gather all chambers data
      const chambers = [];
      const totalCh = typeof window.VienixGetTotalChambers === 'function' ? window.VienixGetTotalChambers() : 8;
      for (let ch = 1; ch <= totalCh; ch++) {
        let content = '';
        let metaRaw = null;
        if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
          content = window.VienixIDB.getSync('vienix_chamber_' + ch, 'yaser_chamber_' + ch) || '';
          metaRaw = window.VienixIDB.getSync('vienix_chamber_meta_' + ch, 'yaser_chamber_meta_' + ch);
        } else {
          content = localStorage.getItem('vienix_chamber_' + ch) || localStorage.getItem('yaser_chamber_' + ch) || '';
          metaRaw = localStorage.getItem('vienix_chamber_meta_' + ch) || localStorage.getItem('yaser_chamber_meta_' + ch) || null;
        }

        let meta = null;
        if (metaRaw) {
          try { meta = typeof metaRaw === 'string' ? JSON.parse(metaRaw) : metaRaw; } catch (e) { meta = null; }
        }

        // Chamber 1 legacy fallback
        if (ch === 1 && !content) {
          if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
            content = window.VienixIDB.getSync('vienix_md_content', 'yaser_md_content') || '';
          } else {
            content = localStorage.getItem('vienix_md_content') || localStorage.getItem('yaser_md_content') || '';
          }
        }

        chambers.push({
          chamberId: ch,
          content: content,
          meta: meta,
          hasContent: content.trim().length > 0,
          wordCount: (content.trim().match(/\S+/g) || []).length,
          charCount: content.length
        });
      }

      const readDual = (k) => {
        if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
          const v = window.VienixIDB.getSync(k);
          if (v !== null && v !== undefined) return v;
        }
        return localStorage.getItem(k);
      };

      // 2. Gather Explorer & Custom Folders
      let customFolders = [];
      try {
        customFolders = JSON.parse(readDual('vienix_custom_folders') || '[]');
      } catch (e) { customFolders = []; }

      const folderFiles = {};
      try {
        const fkSet = new Set();
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith('vienix_folder_files_')) fkSet.add(k);
        }
        if (window.VienixIDB && window.VienixIDB.memoryCache) {
          Object.keys(window.VienixIDB.memoryCache).forEach(k => {
            if (k && k.startsWith('vienix_folder_files_')) fkSet.add(k);
          });
        }
        fkSet.forEach(k => {
          const rawFk = readDual(k);
          if (rawFk) folderFiles[k] = JSON.parse(rawFk);
        });
      } catch (e) {}

      let folderNameOverrides = {};
      try {
        folderNameOverrides = JSON.parse(readDual('vienix_folder_name_overrides') || '{}');
      } catch (e) { folderNameOverrides = {}; }

      let deletedDefaultFolders = [];
      try {
        deletedDefaultFolders = JSON.parse(readDual('vienix_deleted_default_folders') || '[]');
      } catch (e) { deletedDefaultFolders = []; }

      let chambersOrder = [];
      try {
        chambersOrder = JSON.parse(readDual('vienix_chambers_order') || '[]');
      } catch (e) { chambersOrder = []; }

      let activeExplorerFile = null;
      try {
        activeExplorerFile = JSON.parse(readDual('vienix_active_explorer_file') || 'null');
      } catch (e) { activeExplorerFile = null; }

      // 3. Gather Settings
      let settings = {};
      try {
        settings = JSON.parse(localStorage.getItem('vienix_settings') || '{}');
      } catch (e) { settings = {}; }

      // 4. Raw key dump for 100% loss-less fallback
      const rawVienixData = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('vienix_') || k.startsWith('yaser_')) && !k.startsWith('vienix_history_')) {
          rawVienixData[k] = localStorage.getItem(k);
        }
      }
      if (window.VienixIDB && window.VienixIDB.memoryCache) {
        Object.keys(window.VienixIDB.memoryCache).forEach(k => {
          if ((k.startsWith('vienix_') || k.startsWith('yaser_')) && !k.startsWith('vienix_history_')) {
            rawVienixData[k] = window.VienixIDB.memoryCache[k];
          }
        });
      }

      const backupPackage = {
        app: 'Vienix Markdown Editor',
        version: '1.0',
        generator: 'Vienix Storage Shield',
        timestamp: timestamp,
        timestampLocal: dateFormatted,
        stats: {
          chambersCount: chambers.filter(c => c.hasContent).length,
          customFoldersCount: customFolders.length,
          totalKeys: Object.keys(rawVienixData).length
        },
        payload: {
          chambers: chambers,
          customFolders: customFolders,
          folderFiles: folderFiles,
          folderNameOverrides: folderNameOverrides,
          deletedDefaultFolders: deletedDefaultFolders,
          chambersOrder: chambersOrder,
          activeExplorerFile: activeExplorerFile,
          settings: settings,
          rawKeys: rawVienixData
        }
      };

      const jsonStr = JSON.stringify(backupPackage, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);

      // File name format: vienix-backup-YYYY-MM-DD-HHmm.json
      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      const hh = String(now.getHours()).padStart(2, '0');
      const min = String(now.getMinutes()).padStart(2, '0');
      const filename = `vienix-full-backup-${yyyy}-${mm}-${dd}-${hh}${min}.json`;

      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      this.showCustomModal({
        title: 'تم تصدير النسخة الاحتياطية الشاملة بنجاح ✅',
        icon: '💾',
        content: `
          <p style="margin-bottom:12px; color:var(--text-secondary);">تم تجميع كافة بياناتك في ملف JSON محلي آمن جاهز للحفظ أو النقل لأي جهاز آخر:</p>
          <div style="background:var(--bg-canvas); border:1px solid var(--border-color); border-radius:8px; padding:12px; font-size:0.85rem; line-height:1.7;">
            <div>• اسم الملف: <strong style="color:var(--accent-color);">${filename}</strong></div>
            <div>• عدد الحجرات المحفوظة: <strong>${backupPackage.stats.chambersCount} حجرة</strong></div>
            <div>• المجلدات المخصصة: <strong>${backupPackage.stats.customFoldersCount} مجلد</strong></div>
            <div>• إعدادات المحرر والمظهر: <strong>محفوظة بالكامل</strong></div>
          </div>
        `,
        confirmText: 'حسناً، فهمت'
      });
    },

    // ─────────────────────────────────────────────────────────────
    // 5. FULL WORKSPACE RESTORE (.JSON)
    // ─────────────────────────────────────────────────────────────
    triggerRestore: function () {
      let input = document.getElementById('vienix-restore-file-input');
      if (!input) {
        input = document.createElement('input');
        input.type = 'file';
        input.id = 'vienix-restore-file-input';
        input.accept = '.json,application/json';
        input.style.display = 'none';
        document.body.appendChild(input);

        input.addEventListener('change', (e) => {
          const file = e.target.files && e.target.files[0];
          if (!file) return;
          this.processRestoreFile(file);
          input.value = ''; // reset for subsequent triggers
        });
      }
      input.click();
    },

    processRestoreFile: function (file) {
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const raw = e.target.result;
          const data = JSON.parse(raw);

          // Validation
          const isVienixBackup = (data.app && data.app.includes('Vienix')) ||
            (data.payload && (data.payload.chambers || data.payload.rawKeys)) ||
            (data.rawKeys && Object.keys(data.rawKeys).some(k => k.startsWith('vienix_')));

          if (!isVienixBackup) {
            alert('الملف المحدد ليس نسخة احتياطية صالحة من تطبيق Vienix Markdown Editor!');
            return;
          }

          const payload = data.payload || data;
          const escHtml = window.escapeHtml || ((v) => String(v ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m])));
          const chambersCount = (payload.chambers && payload.chambers.length) || 'غير محدد';
          const backupDate = data.timestampLocal || data.timestamp || 'غير معروف';

          // Show confirmation modal
          this.showCustomModal({
            title: 'استعادة النسخة الاحتياطية الشاملة 📂',
            icon: '⚠️',
            content: `
              <p style="margin-bottom:10px; color:var(--text-secondary);">تم فحص الملف بنجاح، تفاصيل النسخة الاحتياطية:</p>
              <div style="background:var(--bg-canvas); border:1px solid var(--border-color); border-radius:8px; padding:12px; font-size:0.85rem; line-height:1.7; margin-bottom:12px;">
                <div>• تاريخ النسخة: <strong>${escHtml(backupDate)}</strong></div>
                <div>• عدد الحجرات المتوفرة: <strong>${escHtml(chambersCount)}</strong></div>
                <div>• حجم الملف: <strong>${(file.size / 1024).toFixed(1)} KB</strong></div>
              </div>
              <p style="color:#ef4444; font-weight:600; font-size:0.85rem;">
                ⚠️ تنبيه: استعادة النسخة ستستبدل الحجرات والمجلدات والإعدادات الحالية بما هو موجود في الملف. هل تود المتابعة؟
              </p>
            `,
            confirmText: 'نعم، استعادة الآن وإعادة التحميل',
            confirmColor: '#6366f1',
            cancelText: 'إلغاء',
            onConfirm: async () => {
              await this.applyRestore(payload);
            }
          });
        } catch (err) {
          alert('تعذر قراءة ملف النسخة الاحتياطية! تأكد من أن الملف سليم وبصيغة JSON صالحة.');
          console.error(err);
        }
      };
      reader.readAsText(file, 'utf-8');
    },

    applyRestore: async function (payload) {
      try {
        if (window.VienixIDB && typeof window.VienixIDB.openDB === 'function') {
          try { await window.VienixIDB.openDB(); } catch (_) {}
        }

        const idbActive = !!(window.VienixIDB && window.VienixIDB.isReady && window.VienixIDB.db);
        const batchWrites = new Map();
        const batchDeletes = new Set();
        const priorityLSWrites = [];
        const secondaryLSWrites = [];

        const DRIVE_AND_SESSION_KEYS = new Set([
          'vienix_drive_token', 'vienix_drive_token_expires', 'vienix_drive_profile',
          'vienix_drive_connected', 'vienix_drive_connected_email', 'vienix_drive_folder_id',
          'vienix_drive_last_sync', 'vienix_drive_pending_sync',
          'vienix_drive_last_manifest_hash', 'vienix_drive_last_manifest_md5',
          'vienix_google_client_id', 'vienix_pre_pull_backup'
        ]);

        const isPriorityMetaKey = (k) =>
          k === 'vienix_custom_folders' ||
          k === 'vienix_folder_name_overrides' ||
          k === 'vienix_deleted_default_folders' ||
          k === 'vienix_explorer_spaces' ||
          k === 'vienix_active_space' ||
          k.startsWith('vienix_space_chambers_') ||
          k === 'vienix_chambers_order' ||
          k === 'vienix_settings' ||
          k === 'vienix_total_chambers' ||
          k === 'vienix_app_initialized' ||
          k === 'vienix_idb_migrated_v1' ||
          k.startsWith('vienix_folder_files_');

        const shouldMirrorToLS = (k, strVal) => {
          if (k.startsWith('vienix_image_') || k.startsWith('vienix_attachment_') || k.startsWith('vienix_history_')) return false;
          if (idbActive) {
            if (/^yaser_(?:chamber_|md_content)/.test(k)) return false;
            const mCh = k.match(/^vienix_chamber_(?:meta_)?(\d+)$/);
            if (mCh && parseInt(mCh[1], 10) >= 8) return false;
          }
          return strVal.length < 50000;
        };

        const restoreSet = (k, v) => {
          if (!k || v === null || v === undefined) return;
          const strVal = typeof v === 'string' ? v : JSON.stringify(v);
          batchDeletes.delete(k);
          batchWrites.set(k, strVal);
          if (shouldMirrorToLS(k, strVal)) {
            if (isPriorityMetaKey(k)) {
              priorityLSWrites.push([k, strVal]);
            } else {
              secondaryLSWrites.push([k, strVal]);
            }
          } else if (!DRIVE_AND_SESSION_KEYS.has(k)) {
            try { localStorage.removeItem(k); } catch (_) {}
          }
        };

        const restoreDelete = (k) => {
          if (!k || DRIVE_AND_SESSION_KEYS.has(k)) return;
          batchWrites.delete(k);
          batchDeletes.add(k);
          try { localStorage.removeItem(k); } catch (_) {}
        };

        // 0. Purge all non-session workspace keys from localStorage & VienixIDB so old accounts/dirty states cannot bleed through
        try {
          const existingKeys = new Set();
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && (k.startsWith('vienix_') || k.startsWith('yaser_'))) existingKeys.add(k);
          }
          if (window.VienixIDB && window.VienixIDB.memoryCache) {
            Object.keys(window.VienixIDB.memoryCache).forEach(k => {
              if (k && (k.startsWith('vienix_') || k.startsWith('yaser_'))) existingKeys.add(k);
            });
          }
          existingKeys.forEach(k => {
            if (DRIVE_AND_SESSION_KEYS.has(k)) return;
            if (k.startsWith('vienix_image_') || k.startsWith('vienix_attachment_')) {
              // Keep existing image assets only if referenced in payload or payload didn't carry images
              if (payload.rawKeys && Object.prototype.hasOwnProperty.call(payload.rawKeys, k)) return;
            }
            if (!k.startsWith('vienix_image_') && !k.startsWith('vienix_attachment_')) {
              restoreDelete(k);
            }
          });
        } catch (e) {}

        // 1. Identify all chambers present in incoming payload
        const presentChambers = new Map(); // chNum -> { content, meta }

        if (payload.rawKeys && typeof payload.rawKeys === 'object') {
          Object.keys(payload.rawKeys).forEach(k => {
            const m = k.match(/^(?:vienix|yaser)_chamber_(\d+)$/);
            if (m) {
              const chNum = parseInt(m[1], 10);
              const val = payload.rawKeys[k];
              if (val !== null && val !== undefined) {
                if (!presentChambers.has(chNum)) presentChambers.set(chNum, {});
                presentChambers.get(chNum).content = String(val);
              }
            }
            const mMeta = k.match(/^(?:vienix|yaser)_chamber_meta_(\d+)$/);
            if (mMeta) {
              const chNum = parseInt(mMeta[1], 10);
              const val = payload.rawKeys[k];
              if (val) {
                if (!presentChambers.has(chNum)) presentChambers.set(chNum, {});
                presentChambers.get(chNum).meta = val;
              }
            }
          });

          const legacyCh1 = payload.rawKeys['vienix_md_content'] || payload.rawKeys['yaser_md_content'];
          if (legacyCh1 !== null && legacyCh1 !== undefined) {
            if (!presentChambers.has(1)) presentChambers.set(1, {});
            if (presentChambers.get(1).content === undefined) presentChambers.get(1).content = String(legacyCh1);
          }
        }

        if (Array.isArray(payload.chambers)) {
          payload.chambers.forEach(ch => {
            if (ch && ch.chamberId) {
              const chNum = parseInt(ch.chamberId, 10);
              if (ch.content !== undefined && ch.content !== null) {
                if (!presentChambers.has(chNum)) presentChambers.set(chNum, {});
                presentChambers.get(chNum).content = String(ch.content);
              }
              if (ch.meta) {
                if (!presentChambers.has(chNum)) presentChambers.set(chNum, {});
                presentChambers.get(chNum).meta = ch.meta;
              }
            }
          });
        }

        // 2. Restore critical folder hierarchy & settings FIRST (protects them even if localStorage fills later)
        const parseJsonArray = (raw) => {
          if (Array.isArray(raw)) return raw;
          if (typeof raw === 'string') {
            try {
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed)) return parsed;
            } catch (_) {}
          }
          return null;
        };

        const cfTop = parseJsonArray(payload.customFolders);
        const cfRaw = payload.rawKeys ? parseJsonArray(payload.rawKeys['vienix_custom_folders']) : null;
        const authoritativeCF = (cfTop && cfTop.length > 0)
          ? cfTop
          : (cfRaw && cfRaw.length > 0)
            ? cfRaw
            : (cfTop || cfRaw || []);
        restoreSet('vienix_custom_folders', JSON.stringify(authoritativeCF));

        if (payload.folderNameOverrides) {
          const val = typeof payload.folderNameOverrides === 'string' ? payload.folderNameOverrides : JSON.stringify(payload.folderNameOverrides);
          restoreSet('vienix_folder_name_overrides', val);
        } else if (payload.rawKeys && payload.rawKeys['vienix_folder_name_overrides'] !== undefined) {
          restoreSet('vienix_folder_name_overrides', payload.rawKeys['vienix_folder_name_overrides']);
        } else {
          restoreDelete('vienix_folder_name_overrides');
        }

        if (payload.deletedDefaultFolders) {
          const val = typeof payload.deletedDefaultFolders === 'string' ? payload.deletedDefaultFolders : JSON.stringify(payload.deletedDefaultFolders);
          restoreSet('vienix_deleted_default_folders', val);
        } else if (payload.rawKeys && payload.rawKeys['vienix_deleted_default_folders'] !== undefined) {
          restoreSet('vienix_deleted_default_folders', payload.rawKeys['vienix_deleted_default_folders']);
        } else {
          restoreDelete('vienix_deleted_default_folders');
        }

        // 3. Restore ALL folder files (vienix_folder_files_*) and sync content only for overflow slots num >= 8
        const mergedFolderFiles = new Map();
        const collectFolderKeyVal = (fk, val, preferIncoming = false) => {
          if (!fk || !fk.startsWith('vienix_folder_files_') || val === null || val === undefined) return;
          let arr = null;
          try {
            arr = typeof val === 'string' ? JSON.parse(val) : val;
          } catch (_) { arr = null; }
          if (Array.isArray(arr)) {
            if (preferIncoming || !mergedFolderFiles.has(fk)) {
              mergedFolderFiles.set(fk, arr);
            }
          }
        };
        if (payload.rawKeys && typeof payload.rawKeys === 'object') {
          Object.keys(payload.rawKeys).forEach(k => collectFolderKeyVal(k, payload.rawKeys[k], false));
        }
        if (payload.folderFiles && typeof payload.folderFiles === 'object') {
          Object.keys(payload.folderFiles).forEach(k => collectFolderKeyVal(k, payload.folderFiles[k], true));
        }

        let maxChambers = 8;
        if (typeof window.VienixGetTotalChambers === 'function') {
          maxChambers = Math.max(maxChambers, window.VienixGetTotalChambers());
        }
        presentChambers.forEach((_, chNum) => {
          if (chNum > maxChambers) maxChambers = chNum;
        });
        mergedFolderFiles.forEach((fileList, fk) => {
          fileList.forEach(f => {
            if (!f) return;
            if (typeof f.num === 'number' && f.num > maxChambers) maxChambers = f.num;
            if (typeof f.num === 'number' && f.num >= 8 && presentChambers.has(f.num)) {
              const chC = presentChambers.get(f.num).content;
              if (chC !== undefined && chC !== null && chC !== '' && f.content !== chC) {
                f.content = chC;
              }
            }
          });
          restoreSet(fk, JSON.stringify(fileList));
        });

        // 4. Mirror Chambers 1..maxChambers cleanly
        for (let ch = 1; ch <= maxChambers; ch++) {
          if (presentChambers.has(ch)) {
            const chData = presentChambers.get(ch);
            const contentToRestore = (chData.content !== undefined && chData.content !== null) ? chData.content : '';
            restoreSet('vienix_chamber_' + ch, contentToRestore);
            if (ch <= 7) restoreSet('yaser_chamber_' + ch, contentToRestore);
            if (ch === 1) {
              restoreSet('vienix_md_content', contentToRestore);
              restoreSet('yaser_md_content', contentToRestore);
            }
            if (chData.meta) {
              const metaStr = typeof chData.meta === 'string' ? chData.meta : JSON.stringify(chData.meta);
              restoreSet('vienix_chamber_meta_' + ch, metaStr);
              if (ch <= 7) restoreSet('yaser_chamber_meta_' + ch, metaStr);
            }
          } else {
            restoreSet('vienix_chamber_' + ch, '');
            if (ch <= 7) restoreSet('yaser_chamber_' + ch, '');
            if (ch === 1) {
              restoreSet('vienix_md_content', '');
              restoreSet('yaser_md_content', '');
            }
          }
        }

        // 5. Restore remaining non-chamber rawKeys (settings, theme, images) - excluding layout/auth/already-handled keys
        if (payload.rawKeys && typeof payload.rawKeys === 'object') {
          Object.keys(payload.rawKeys).forEach(k => {
            if (
              k === '__proto__' || k === 'constructor' || k === 'prototype' ||
              (!k.startsWith('vienix_') && !k.startsWith('yaser_')) ||
              /^(?:vienix|yaser)_chamber_/.test(k) ||
              k === 'vienix_md_content' ||
              k === 'yaser_md_content' ||
              k === 'vienix_custom_folders' ||
              k === 'vienix_folder_name_overrides' ||
              k === 'vienix_deleted_default_folders' ||
              k.startsWith('vienix_folder_files_') ||
              DRIVE_AND_SESSION_KEYS.has(k) ||
              /^(?:vienix|yaser)_(?:dock_pos|split_pct|dock_version)/.test(k)
            ) {
              return;
            }
            restoreSet(k, payload.rawKeys[k]);
          });
        }

        if (payload.settings) {
          const val = typeof payload.settings === 'string' ? payload.settings : JSON.stringify(payload.settings);
          restoreSet('vienix_settings', val);
        }

        // 6. Set authoritative workspace state & migration flags so autoMigrateFromLocalStorage never clobbers IDB
        restoreDelete('vienix_active_explorer_file');
        restoreSet('vienix_active_chamber', '1');
        restoreSet('vienix_total_chambers', String(maxChambers));
        restoreSet('yaser_total_chambers', String(maxChambers));
        restoreSet('vienix_app_initialized', 'true');
        restoreSet('yaser_app_initialized', 'true');
        restoreSet('vienix_idb_migrated_v1', 'true');

        // 7. Write priority localStorage keys FIRST, then secondary keys
        for (const [k, v] of priorityLSWrites) {
          try { localStorage.setItem(k, v); } catch (_) {}
        }
        for (const [k, v] of secondaryLSWrites) {
          try { localStorage.setItem(k, v); } catch (_) {}
        }

        // 8. Atomically persist deletes & writes to IndexedDB before reload
        if (window.VienixIDB && typeof window.VienixIDB.removeBatch === 'function' && typeof window.VienixIDB.setBatch === 'function') {
          await window.VienixIDB.removeBatch(Array.from(batchDeletes));
          await window.VienixIDB.setBatch(Array.from(batchWrites.entries()));
        } else {
          const idbPromises = [];
          batchDeletes.forEach(k => {
            if (window.VienixIDB && typeof window.VienixIDB.remove === 'function') idbPromises.push(window.VienixIDB.remove(k));
          });
          batchWrites.forEach((v, k) => {
            if (window.VienixIDB && typeof window.VienixIDB.set === 'function') idbPromises.push(window.VienixIDB.set(k, v));
          });
          if (idbPromises.length > 0) await Promise.all(idbPromises);
        }

        sessionStorage.setItem('vienix_restore_success_flash', 'true');
        sessionStorage.setItem('vienix_just_restored', 'true');
        window.location.reload();
      } catch (err) {
        alert('حدث خطأ أثناء استعادة البيانات: ' + err.message);
        console.error(err);
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 6. SILENT PRE-PULL BACKUP (Feature 3: Safety Net)
    // ─────────────────────────────────────────────────────────────
    /**
     * Creates a silent in-memory backup of the entire workspace BEFORE any
     * cloud pull or merge overwrites local data.  The backup is stored in
     * sessionStorage so the user can download it during this browser session.
     * Returns the backup JSON string for optional external use.
     */
    createSilentBackup: function () {
      try {
        const maxCh = typeof window.VienixGetTotalChambers === 'function' ? window.VienixGetTotalChambers() : 8;
        const scanLimit = Math.max(16, maxCh);
        const snapshot = { timestamp: new Date().toISOString(), chambers: {}, rawKeys: {} };

        for (let ch = 1; ch <= scanLimit; ch++) {
          let content = '';
          let meta = null;
          if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
            content = window.VienixIDB.getSync('vienix_chamber_' + ch, 'yaser_chamber_' + ch) || '';
            meta = window.VienixIDB.getSync('vienix_chamber_meta_' + ch, 'yaser_chamber_meta_' + ch) || null;
          } else {
            content = localStorage.getItem('vienix_chamber_' + ch) || localStorage.getItem('yaser_chamber_' + ch) || '';
            meta = localStorage.getItem('vienix_chamber_meta_' + ch) || localStorage.getItem('yaser_chamber_meta_' + ch) || null;
          }
          if (ch === 1 && !content) {
            content = (window.VienixIDB && typeof window.VienixIDB.getSync === 'function')
              ? (window.VienixIDB.getSync('vienix_md_content', 'yaser_md_content') || '')
              : (localStorage.getItem('vienix_md_content') || localStorage.getItem('yaser_md_content') || '');
          }
          if (content && content.trim().length > 0) {
            snapshot.chambers[ch] = { content: content, meta: meta };
          }
        }

        // Also snapshot all vienix_ / yaser_ keys
        const keySet = new Set();
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && (k.startsWith('vienix_') || k.startsWith('yaser_')) && !k.startsWith('vienix_history_')) keySet.add(k);
        }
        if (window.VienixIDB && window.VienixIDB.memoryCache) {
          Object.keys(window.VienixIDB.memoryCache).forEach(k => {
            if ((k.startsWith('vienix_') || k.startsWith('yaser_')) && !k.startsWith('vienix_history_')) keySet.add(k);
          });
        }
        keySet.forEach(k => {
          const val = (window.VienixIDB && window.VienixIDB.memoryCache && window.VienixIDB.memoryCache[k] !== undefined)
            ? window.VienixIDB.memoryCache[k]
            : localStorage.getItem(k);
          if (val !== null) snapshot.rawKeys[k] = val;
        });

        const jsonStr = JSON.stringify(snapshot);
        try { sessionStorage.setItem('vienix_pre_pull_backup', jsonStr); } catch (e) {
          console.warn('[VienixStorage] Pre-pull backup too large for sessionStorage, keeping in memory only.');
          window._vienixPrePullBackup = jsonStr;
        }
        console.log('[VienixStorage] Silent pre-pull backup created (' + Object.keys(snapshot.chambers).length + ' chambers).');
        return jsonStr;
      } catch (err) {
        console.error('[VienixStorage] Failed to create silent backup:', err);
        return null;
      }
    },

    /**
     * Downloads the most recent silent pre-pull backup as a JSON file.
     */
    downloadPrePullBackup: function () {
      const raw = sessionStorage.getItem('vienix_pre_pull_backup') || window._vienixPrePullBackup;
      if (!raw) {
        if (window.showToast) window.showToast('لا توجد نسخة احتياطية مؤقتة متاحة حالياً.', 'warning', 3000);
        return;
      }
      const blob = new Blob([raw], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const now = new Date();
      const filename = `vienix-pre-pull-backup-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}.json`;
      const a = document.createElement('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a); a.click();
      document.body.removeChild(a); URL.revokeObjectURL(url);
      if (window.showToast) window.showToast('💾 تم تنزيل النسخة الاحتياطية المؤقتة بنجاح.', 'success', 2500);
    },

    // ─────────────────────────────────────────────────────────────
    // 7. SMART MERGE (Feature 2: Merge Instead of Replace)
    // ─────────────────────────────────────────────────────────────
    /**
     * Merges incoming cloud payload with local data:
     *  - Chambers present in cloud → overwrite local with cloud version
     *  - Chambers present ONLY locally (not in cloud) → KEEP them as-is
     *  - Then triggers auto-push to upload the merged result back to cloud
     */
    applyMerge: async function (payload) {
      try {
        if (window.VienixIDB && typeof window.VienixIDB.openDB === 'function') {
          try { await window.VienixIDB.openDB(); } catch (_) {}
        }
        const idbActive = !!(window.VienixIDB && window.VienixIDB.isReady && window.VienixIDB.db);
        const batchWrites = new Map();
        const priorityLSWrites = [];
        const secondaryLSWrites = [];

        const isPriorityMetaKey = (k) =>
          k === 'vienix_custom_folders' ||
          k === 'vienix_folder_name_overrides' ||
          k === 'vienix_deleted_default_folders' ||
          k === 'vienix_settings' ||
          k === 'vienix_total_chambers' ||
          k === 'vienix_app_initialized' ||
          k === 'vienix_idb_migrated_v1' ||
          k.startsWith('vienix_folder_files_');

        const mergeSet = (k, v) => {
          if (!k || v === null || v === undefined) return;
          const strVal = typeof v === 'string' ? v : JSON.stringify(v);
          const isImageAsset = k.startsWith('vienix_image_') || k.startsWith('vienix_attachment_');
          const mCh = k.match(/^(?:vienix|yaser)_chamber_(?:meta_)?(\d+)$/);
          const isOverflowOrDup = idbActive && (
            /^yaser_(?:chamber_|md_content)/.test(k) ||
            (mCh && parseInt(mCh[1], 10) >= 8)
          );
          batchWrites.set(k, strVal);
          if (!isImageAsset && !isOverflowOrDup && !k.startsWith('vienix_history_') && strVal.length < 50000) {
            if (isPriorityMetaKey(k)) priorityLSWrites.push([k, strVal]);
            else secondaryLSWrites.push([k, strVal]);
          } else if (!isImageAsset && !k.startsWith('vienix_drive_')) {
            try { localStorage.removeItem(k); } catch (e) {}
          }
        };

        // 1. Identify chambers in the incoming cloud payload
        const cloudChambers = new Map();

        if (payload.rawKeys && typeof payload.rawKeys === 'object') {
          Object.keys(payload.rawKeys).forEach(k => {
            const m = k.match(/^(?:vienix|yaser)_chamber_(\d+)$/);
            if (m) {
              const chNum = parseInt(m[1], 10);
              const val = payload.rawKeys[k];
              if (val !== null && val !== undefined && String(val).trim().length > 0) {
                if (!cloudChambers.has(chNum)) cloudChambers.set(chNum, {});
                cloudChambers.get(chNum).content = String(val);
              }
            }
            const mMeta = k.match(/^(?:vienix|yaser)_chamber_meta_(\d+)$/);
            if (mMeta) {
              const chNum = parseInt(mMeta[1], 10);
              if (payload.rawKeys[k]) {
                if (!cloudChambers.has(chNum)) cloudChambers.set(chNum, {});
                cloudChambers.get(chNum).meta = payload.rawKeys[k];
              }
            }
          });
          const legacyCh1 = payload.rawKeys['vienix_md_content'] || payload.rawKeys['yaser_md_content'];
          if (legacyCh1 !== null && legacyCh1 !== undefined && String(legacyCh1).trim().length > 0) {
            if (!cloudChambers.has(1)) cloudChambers.set(1, {});
            if (cloudChambers.get(1).content === undefined) cloudChambers.get(1).content = String(legacyCh1);
          }
        }

        if (Array.isArray(payload.chambers)) {
          payload.chambers.forEach(ch => {
            if (ch && ch.chamberId) {
              const chNum = parseInt(ch.chamberId, 10);
              if (ch.content !== undefined && ch.content !== null) {
                if (!cloudChambers.has(chNum)) cloudChambers.set(chNum, {});
                cloudChambers.get(chNum).content = String(ch.content);
              }
              if (ch.meta) {
                if (!cloudChambers.has(chNum)) cloudChambers.set(chNum, {});
                cloudChambers.get(chNum).meta = ch.meta;
              }
            }
          });
        }

        // 1b. Pre-collect incoming Cloud folderFiles map & normalized non-empty content signatures
        // so moved/renamed files are NEVER duplicated across folders or kept in vacated chambers 1..7.
        const normalizeTextSig = (txt) => String(txt || '').replace(/\r\n/g, '\n').trim();
        const cloudNormalizedContents = new Set();
        cloudChambers.forEach((chData, chNum) => {
          if (chNum >= 1 && chNum <= 7 && chData && chData.content) {
            const sig = normalizeTextSig(chData.content);
            if (sig) cloudNormalizedContents.add(sig);
          }
        });

        const cloudFolderListsByFk = new Map(); // fk -> array
        const cloudFileTargetById = new Map(); // file.id -> { fk, file }
        const parseCloudArr = (val) => {
          if (Array.isArray(val)) return val;
          if (typeof val === 'string') {
            try { const p = JSON.parse(val); return Array.isArray(p) ? p : []; } catch (_) {}
          }
          return [];
        };
        if (payload.rawKeys && typeof payload.rawKeys === 'object') {
          Object.keys(payload.rawKeys).forEach(k => {
            if (k && k.startsWith('vienix_folder_files_')) {
              cloudFolderListsByFk.set(k, parseCloudArr(payload.rawKeys[k]));
            }
          });
        }
        if (payload.folderFiles && typeof payload.folderFiles === 'object') {
          Object.keys(payload.folderFiles).forEach(k => {
            if (k && k.startsWith('vienix_folder_files_')) {
              cloudFolderListsByFk.set(k, parseCloudArr(payload.folderFiles[k]));
            }
          });
        }
        cloudFolderListsByFk.forEach((arr, fk) => {
          arr.forEach(f => {
            if (!f) return;
            const resolvedContent = (typeof f.num === 'number' && f.num >= 8 && cloudChambers.has(f.num))
              ? cloudChambers.get(f.num).content
              : f.content;
            const sig = normalizeTextSig(resolvedContent);
            if (sig) cloudNormalizedContents.add(sig);
            if (f.id && !cloudFileTargetById.has(f.id)) {
              cloudFileTargetById.set(f.id, { fk, file: f });
            }
          });
        });

        // 2. MERGE: only overwrite chambers that exist in cloud; skip keeping chambers already moved to Cloud folders
        const maxLocalCh = typeof window.VienixGetTotalChambers === 'function' ? window.VienixGetTotalChambers() : 8;
        let maxCloudCh = 8;
        cloudChambers.forEach((_, chNum) => {
          if (chNum > maxCloudCh) maxCloudCh = chNum;
        });
        const scanLimit = Math.max(16, maxLocalCh, maxCloudCh);
        let mergedFromCloud = 0;
        let keptLocal = 0;

        for (let ch = 1; ch <= scanLimit; ch++) {
          if (cloudChambers.has(ch)) {
            // Cloud has this chamber → overwrite local
            const chData = cloudChambers.get(ch);
            const contentToSet = (chData.content !== undefined && chData.content !== null) ? chData.content : '';
            mergeSet('vienix_chamber_' + ch, contentToSet);
            if (ch <= 7) mergeSet('yaser_chamber_' + ch, contentToSet);
            if (ch === 1) {
              mergeSet('vienix_md_content', contentToSet);
              mergeSet('yaser_md_content', contentToSet);
            }
            if (chData.meta) {
              const metaStr = typeof chData.meta === 'string' ? chData.meta : JSON.stringify(chData.meta);
              mergeSet('vienix_chamber_meta_' + ch, metaStr);
              if (ch <= 7) mergeSet('yaser_chamber_meta_' + ch, metaStr);
            }
            mergedFromCloud++;
          } else {
            // Cloud does NOT have this chamber → keep ONLY if its content was NOT already moved to Cloud
            let localContent = '';
            if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
              localContent = window.VienixIDB.getSync('vienix_chamber_' + ch, 'yaser_chamber_' + ch) || '';
            } else {
              localContent = localStorage.getItem('vienix_chamber_' + ch) || localStorage.getItem('yaser_chamber_' + ch) || '';
            }
            const localSig = normalizeTextSig(localContent);
            if (localSig.length > 0 && cloudNormalizedContents.has(localSig)) {
              mergeSet('vienix_chamber_' + ch, '');
              if (ch <= 7) mergeSet('yaser_chamber_' + ch, '');
              if (ch === 1) {
                mergeSet('vienix_md_content', '');
                mergeSet('yaser_md_content', '');
              }
              mergeSet('vienix_chamber_meta_' + ch, JSON.stringify({ customTitle: '', folder: 'book', updatedAt: Date.now(), words: 0, chars: 0 }));
            } else if (localSig.length > 0) {
              keptLocal++;
            }
          }
        }

        // 3. Restore non-chamber, non-folder rawKeys from cloud (settings, images, etc.)
        if (payload.rawKeys && typeof payload.rawKeys === 'object') {
          Object.keys(payload.rawKeys).forEach(k => {
            if (
              /^(?:vienix|yaser)_chamber_/.test(k) ||
              k === 'vienix_md_content' ||
              k === 'yaser_md_content' ||
              k === 'vienix_custom_folders' ||
              k === 'vienix_folder_name_overrides' ||
              k === 'vienix_deleted_default_folders' ||
              k.startsWith('vienix_folder_files_') ||
              k.startsWith('vienix_drive_') ||
              /^(?:vienix|yaser)_(?:dock_pos|split_pct|dock_version)/.test(k)
            ) {
              return;
            }
            if (k === 'vienix_ai_word_pins_v1') {
              try {
                const localPinsRaw = (window.VienixIDB && typeof window.VienixIDB.getSync === 'function')
                  ? (window.VienixIDB.getSync(k) || localStorage.getItem(k))
                  : localStorage.getItem(k);
                if (window.VienixWordAiPins && typeof window.VienixWordAiPins.mergeStorePayloads === 'function') {
                  const mergedPinsStr = window.VienixWordAiPins.mergeStorePayloads(localPinsRaw, payload.rawKeys[k]);
                  const countPins = (raw) => {
                    try {
                      const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
                      if (!p || !p.files) return 0;
                      return Object.values(p.files).reduce((s, b) => s + (b ? Object.keys(b).length : 0), 0);
                    } catch (_) { return 0; }
                  };
                  if (countPins(mergedPinsStr) > countPins(payload.rawKeys[k])) {
                    keptLocal++;
                  }
                  mergeSet(k, mergedPinsStr);
                  return;
                }
              } catch (_) {}
            }
            mergeSet(k, payload.rawKeys[k]);
          });
        }

        // 3b. Smart Merge Custom Folders (Union of local and cloud folders, preserving hierarchy)
        try {
          let localFolders = [];
          const rawLocF = (window.VienixIDB && typeof window.VienixIDB.getSync === 'function')
            ? (window.VienixIDB.getSync('vienix_custom_folders') || localStorage.getItem('vienix_custom_folders'))
            : localStorage.getItem('vienix_custom_folders');
          if (rawLocF) {
            try { localFolders = typeof rawLocF === 'string' ? JSON.parse(rawLocF) : rawLocF; } catch (e) {}
          }
          if (!Array.isArray(localFolders)) localFolders = [];
          let incomingFolders = [];
          if (payload.customFolders) {
            incomingFolders = Array.isArray(payload.customFolders) ? payload.customFolders : JSON.parse(payload.customFolders);
          } else if (payload.rawKeys && payload.rawKeys['vienix_custom_folders']) {
            try { incomingFolders = JSON.parse(payload.rawKeys['vienix_custom_folders']); } catch (e) {}
          }

          if (Array.isArray(incomingFolders) && incomingFolders.length > 0) {
            const folderMap = new Map();
            localFolders.forEach(f => { if (f && f.key) folderMap.set(f.key, f); });
            incomingFolders.forEach(f => {
              if (f && f.key) {
                if (!folderMap.has(f.key)) {
                  folderMap.set(f.key, f);
                } else {
                  const existing = folderMap.get(f.key);
                  folderMap.set(f.key, Object.assign({}, existing, f));
                }
              }
            });
            mergeSet('vienix_custom_folders', JSON.stringify(Array.from(folderMap.values())));
          }
        } catch (e) {}

        // 3c. Smart Merge Folder Files globally across ALL folders (prevents moved/renamed duplicates)
        try {
          const allFolderKeys = new Set();
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith('vienix_folder_files_')) allFolderKeys.add(k);
          }
          cloudFolderListsByFk.forEach((_, k) => allFolderKeys.add(k));

          if (window.VienixIDB && window.VienixIDB.memoryCache) {
            Object.keys(window.VienixIDB.memoryCache).forEach(k => {
              if (k && k.startsWith('vienix_folder_files_')) allFolderKeys.add(k);
            });
          }

          const seenGlobalFileIds = new Set();

          allFolderKeys.forEach(fk => {
            let localList = [];
            const rawLoc = (window.VienixIDB && typeof window.VienixIDB.getSync === 'function')
              ? (window.VienixIDB.getSync(fk) || localStorage.getItem(fk))
              : localStorage.getItem(fk);
            if (rawLoc) {
              try { localList = typeof rawLoc === 'string' ? JSON.parse(rawLoc) : rawLoc; } catch (e) {}
            }
            if (!Array.isArray(localList)) localList = [];

            const cloudList = cloudFolderListsByFk.get(fk) || [];
            const fileMap = new Map();

            // Keep only local files that were NOT moved to another Cloud folder & are NOT obsolete copies
            localList.forEach(f => {
              if (!f || !f.id) return;
              if (cloudFileTargetById.has(f.id)) {
                const cloudTarget = cloudFileTargetById.get(f.id);
                if (cloudTarget.fk !== fk) {
                  return; // Moved to cloudTarget.fk on another device: drop stale local copy here
                }
                if (!seenGlobalFileIds.has(f.id)) {
                  fileMap.set(f.id, f);
                }
              } else {
                const locSig = normalizeTextSig(f.content);
                if (locSig.length > 0 && cloudNormalizedContents.has(locSig)) {
                  return; // Identical note already exists in Cloud (moved/migrated under a new id)
                }
                if (!seenGlobalFileIds.has(f.id)) {
                  fileMap.set(f.id, f);
                  keptLocal++;
                }
              }
            });

            // Apply authoritative Cloud files for this folder
            cloudList.forEach(f => {
              if (!f || !f.id) return;
              if (seenGlobalFileIds.has(f.id) && !fileMap.has(f.id)) return;
              const slotContent = (typeof f.num === 'number' && f.num >= 8 && cloudChambers.has(f.num))
                ? cloudChambers.get(f.num).content
                : f.content;

              if (!fileMap.has(f.id)) {
                const copy = Object.assign({}, f);
                if (slotContent !== undefined && slotContent !== null) copy.content = slotContent;
                fileMap.set(f.id, copy);
              } else {
                const locF = fileMap.get(f.id);
                if (slotContent !== undefined && slotContent !== null && slotContent !== '') {
                  locF.content = slotContent;
                }
                if (f.title) locF.title = f.title;
                if (typeof f.num === 'number') locF.num = f.num;
                if (f.updatedAt) locF.updatedAt = f.updatedAt;
                fileMap.set(f.id, locF);
              }
              seenGlobalFileIds.add(f.id);
            });

            fileMap.forEach((f, id) => seenGlobalFileIds.add(id));
            mergeSet(fk, JSON.stringify(Array.from(fileMap.values())));
          });

          // Clear activeExplorerFile if it pointed to a stale folder after a cross-folder move
          try {
            const rawActExp = (window.VienixIDB && typeof window.VienixIDB.getSync === 'function')
              ? (window.VienixIDB.getSync('vienix_active_explorer_file') || localStorage.getItem('vienix_active_explorer_file'))
              : localStorage.getItem('vienix_active_explorer_file');
            if (rawActExp) {
              const actExp = typeof rawActExp === 'string' ? JSON.parse(rawActExp) : rawActExp;
              if (actExp && actExp.fileId && cloudFileTargetById.has(actExp.fileId)) {
                const target = cloudFileTargetById.get(actExp.fileId);
                actExp.folderKey = target.fk.replace('vienix_folder_files_', '');
                if (target.file && target.file.title) actExp.title = target.file.title;
                mergeSet('vienix_active_explorer_file', JSON.stringify(actExp));
              }
            }
          } catch (_) {}
        } catch (e) {}

        if (payload.settings) {
          const val = typeof payload.settings === 'string' ? payload.settings : JSON.stringify(payload.settings);
          mergeSet('vienix_settings', val);
        }

        mergeSet('vienix_total_chambers', String(scanLimit));
        mergeSet('vienix_app_initialized', 'true');
        mergeSet('yaser_app_initialized', 'true');
        mergeSet('vienix_idb_migrated_v1', 'true');

        for (const [k, v] of priorityLSWrites) {
          try { localStorage.setItem(k, v); } catch (_) {}
        }
        for (const [k, v] of secondaryLSWrites) {
          try { localStorage.setItem(k, v); } catch (_) {}
        }

        if (window.VienixIDB && typeof window.VienixIDB.setBatch === 'function') {
          await window.VienixIDB.setBatch(Array.from(batchWrites.entries()));
        } else if (window.VienixIDB && typeof window.VienixIDB.set === 'function') {
          const pList = [];
          batchWrites.forEach((v, k) => pList.push(window.VienixIDB.set(k, v)));
          await Promise.all(pList);
        }

        if (keptLocal > 0) {
          sessionStorage.setItem('vienix_post_merge_push_needed', 'true');
        }

        sessionStorage.setItem('vienix_merge_success_flash', JSON.stringify({
          mergedFromCloud: mergedFromCloud,
          keptLocal: keptLocal
        }));

        console.log(`[VienixStorage] Smart Merge complete: ${mergedFromCloud} from cloud, ${keptLocal} kept local.`);
        sessionStorage.setItem('vienix_just_restored', 'true');
        window.location.reload();
      } catch (err) {
        alert('حدث خطأ أثناء دمج البيانات: ' + err.message);
        console.error(err);
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 8. SAFE ORPHAN & REDUNDANT STORAGE CLEANUP + QUOTA SHIELD
    // ─────────────────────────────────────────────────────────────
    analyzeCleanupSavings: function () {
      const referencedAssetIds = new Set();
      const activeFileIds = new Set();

      const scanRefs = (text) => {
        if (!text || typeof text !== 'string') return;
        const uriMatches = text.match(/vienix-(?:img|image):\/\/([a-zA-Z0-9_-]+)/g);
        if (uriMatches) {
          uriMatches.forEach(m => {
            const id = m.replace(/^vienix-(?:img|image):\/\//i, '').trim();
            if (id) referencedAssetIds.add(id);
          });
        }
        const attrMatches = text.match(/data-attachment-id=["']?([a-zA-Z0-9_-]+)/g);
        if (attrMatches) {
          attrMatches.forEach(m => {
            const id = m.replace(/^data-attachment-id=["']?/i, '').trim();
            if (id) referencedAssetIds.add(id);
          });
        }
      };

      // 1. Scan active editors in DOM (including unsaved edits!)
      try {
        const ed = document.getElementById('markdown-input');
        const ce = document.getElementById('classic-markdown-input');
        if (ed && ed.value) scanRefs(ed.value);
        if (ce && ce.value) scanRefs(ce.value);
      } catch (_) {}

      // 2. Gather all keys across VienixIDB & localStorage
      const allKeys = new Set();
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k) allKeys.add(k);
        }
      } catch (_) {}
      if (window.VienixIDB && window.VienixIDB.memoryCache) {
        Object.keys(window.VienixIDB.memoryCache).forEach(k => allKeys.add(k));
      }

      const readVal = (k) => {
        if (window.VienixIDB && window.VienixIDB.memoryCache && window.VienixIDB.memoryCache[k] !== undefined) {
          return window.VienixIDB.memoryCache[k];
        }
        try { return localStorage.getItem(k); } catch (_) { return null; }
      };

      // Scan active chambers & folder files
      allKeys.forEach(k => {
        if (/^(?:vienix|yaser)_chamber_(\d+)$/.test(k) || k === 'vienix_md_content' || k === 'yaser_md_content') {
          const v = readVal(k);
          if (typeof v === 'string') scanRefs(v);
        } else if (k.startsWith('vienix_folder_files_')) {
          const folderKey = k.replace('vienix_folder_files_', '');
          const raw = readVal(k);
          if (!raw) return;
          try {
            const list = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(list)) {
              list.forEach(item => {
                if (!item) return;
                if (item.id) activeFileIds.add(`${folderKey}_${item.id}`);
                if (item.content) scanRefs(item.content);
              });
            }
          } catch (_) {}
        }
      });

      const orphanImages = [];
      const orphanHistories = [];
      const trimHistories = [];
      let reclaimableIDBChars = 0;

      allKeys.forEach(k => {
        if (k.startsWith('vienix_image_') || k.startsWith('vienix_attachment_')) {
          const id = k.replace(/^vienix_(?:image|attachment)_/, '');
          if (!referencedAssetIds.has(id)) {
            const v = String(readVal(k) || '');
            const chars = k.length + v.length;
            orphanImages.push({ key: k, bytes: chars * 2 });
            reclaimableIDBChars += chars;
          }
        } else if (k.startsWith('vienix_history_')) {
          const raw = readVal(k);
          const docId = k.replace('vienix_history_', '');
          if (docId.startsWith('file_')) {
            const fileToken = docId.slice(5); // "<folderKey>_<fileId>"
            if (!activeFileIds.has(fileToken)) {
              const v = String(raw || '');
              const chars = k.length + v.length;
              orphanHistories.push({ key: k, bytes: chars * 2 });
              reclaimableIDBChars += chars;
              return;
            }
          }
          // Trim huge undo stacks beyond the most recent 25 snapshots per document
          try {
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (parsed && Array.isArray(parsed.undoStack) && parsed.undoStack.length > 25) {
              const trimmed = Object.assign({}, parsed, {
                undoStack: parsed.undoStack.slice(-25),
                redoStack: Array.isArray(parsed.redoStack) ? parsed.redoStack.slice(-15) : []
              });
              const oldLen = String(raw || '').length;
              const newStr = JSON.stringify(trimmed);
              const savedChars = Math.max(0, oldLen - newStr.length);
              if (savedChars > 1000) {
                trimHistories.push({ key: k, newVal: newStr, savedBytes: savedChars * 2 });
                reclaimableIDBChars += savedChars;
              }
            }
          } catch (_) {}
        }
      });

      const lsCandidates = (window.VienixIDB && typeof window.VienixIDB.getRedundantLocalStorageCandidates === 'function')
        ? window.VienixIDB.getRedundantLocalStorageCandidates()
        : [];
      const reclaimableLSBytes = lsCandidates.reduce((sum, item) => sum + ((item.chars || 0) * 2), 0);
      const reclaimableIDBBytes = reclaimableIDBChars * 2;
      const totalReclaimableMB = ((reclaimableIDBBytes + reclaimableLSBytes) / (1024 * 1024)).toFixed(2);
      const hasAnythingToClean = orphanImages.length > 0 || orphanHistories.length > 0 || trimHistories.length > 0 || lsCandidates.length > 0;

      return {
        orphanImages,
        orphanHistories,
        trimHistories,
        lsCandidates,
        reclaimableIDBBytes,
        reclaimableLSBytes,
        totalReclaimableMB,
        hasAnythingToClean
      };
    },

    runSmartStorageCleanup: async function () {
      const analysis = this.analyzeCleanupSavings();
      const deleteKeys = [
        ...analysis.orphanImages.map(x => x.key),
        ...analysis.orphanHistories.map(x => x.key)
      ];
      const updateEntries = analysis.trimHistories.map(x => [x.key, x.newVal]);

      if (deleteKeys.length > 0) {
        if (window.VienixIDB && typeof window.VienixIDB.removeBatch === 'function') {
          await window.VienixIDB.removeBatch(deleteKeys);
        } else {
          deleteKeys.forEach(k => {
            try { localStorage.removeItem(k); } catch (_) {}
            if (window.VienixIDB && typeof window.VienixIDB.remove === 'function') window.VienixIDB.remove(k);
          });
        }
      }

      if (updateEntries.length > 0) {
        if (window.VienixIDB && typeof window.VienixIDB.setBatch === 'function') {
          await window.VienixIDB.setBatch(updateEntries);
        } else {
          updateEntries.forEach(([k, v]) => {
            if (window.VienixIDB && typeof window.VienixIDB.set === 'function') window.VienixIDB.set(k, v);
          });
        }
      }

      let lsFreed = { cleanedCount: 0, freedBytes: 0 };
      if (window.VienixIDB && typeof window.VienixIDB.cleanupRedundantLocalStorage === 'function') {
        lsFreed = await window.VienixIDB.cleanupRedundantLocalStorage();
      }

      if (window.VienixIDB && typeof window.VienixIDB.estimateQuota === 'function') {
        await window.VienixIDB.estimateQuota();
      }

      if (typeof window.vienixSyncCleanedHistories === 'function') {
        window.vienixSyncCleanedHistories(
          analysis.orphanHistories.map(x => x.key),
          analysis.trimHistories.map(x => x.key)
        );
      }

      this.updateStatusMeter();
      this.updateSettingsUI();
      return {
        deletedImages: analysis.orphanImages.length,
        deletedHistories: analysis.orphanHistories.length,
        trimmedHistories: analysis.trimHistories.length,
        cleanedLSKeys: lsFreed.cleanedCount || 0,
        freedMB: analysis.totalReclaimableMB
      };
    },

    promptSmartStorageCleanup: function () {
      const analysis = this.analyzeCleanupSavings();
      if (!analysis.hasAnythingToClean) {
        this.showCustomModal({
          title: 'مساحة التخزين نظيفة ✨',
          icon: '🧹',
          content: '<p style="color:var(--text-secondary);">لا توجد صور يتيمة أو سجلات تراجع محذوفة أو نسخ مكررة في <code>localStorage</code> تحتاج إلى تنظيف.</p>',
          confirmText: 'ممتاز'
        });
        return;
      }

      const idbMB = (analysis.reclaimableIDBBytes / (1024 * 1024)).toFixed(2);
      const lsKB = (analysis.reclaimableLSBytes / 1024).toFixed(1);

      this.showCustomModal({
        title: 'تحرير المساحة وتنظيف البقايا',
        icon: '🧹',
        content: `
          <p style="color:var(--text-secondary); margin-bottom:12px;">سيتم تنظيف البيانات غير المستخدمة فقط دون المساس بأي نص أو صورة موجودة في ملفاتك أو حجراتك:</p>
          <div style="background:var(--bg-canvas); border:1px solid var(--border-color); border-radius:8px; padding:12px; font-size:0.84rem; line-height:1.9;">
            <div>🖼️ صور مرفقة محذوفة من النصوص: <strong>${analysis.orphanImages.length}</strong></div>
            <div>🕒 سجلات تراجع قديمة / زائدة: <strong>${analysis.orphanHistories.length + analysis.trimHistories.length}</strong></div>
            <div>💾 نسخ مكررة في localStorage: <strong>${analysis.lsCandidates.length}</strong> (${lsKB} KB)</div>
            <div style="margin-top:6px; padding-top:6px; border-top:1px dashed var(--border-color); color:#10b981; font-weight:700;">
              ✨ إجمالي المساحة التي سيتم تحريرها: ~${analysis.totalReclaimableMB} MB (منها ${idbMB} MB في IndexedDB)
            </div>
          </div>
        `,
        confirmText: 'تنفيذ التنظيف الآمن',
        confirmColor: '#10b981',
        cancelText: 'إلغاء',
        onConfirm: async () => {
          const res = await this.runSmartStorageCleanup();
          if (window.showToast) {
            window.showToast(`تم تحرير ~${res.freedMB} MB وتنظيف البقايا بأمان 🧹✨`, 'success', 3200);
          }
        }
      });
    },

    // ─────────────────────────────────────────────────────────────
    // 6b. DUPLICATE NOTES SCANNER & SAFE CLEANER
    // ─────────────────────────────────────────────────────────────
    analyzeDuplicateNotes: function () {
      const readVal = (k, leg) => {
        if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
          const v = window.VienixIDB.getSync(k, leg);
          if (v !== null && v !== undefined) return v;
        }
        try {
          const lsVal = localStorage.getItem(k);
          if (lsVal !== null) return lsVal;
          if (leg) return localStorage.getItem(leg);
        } catch (_) {}
        return null;
      };

      const folderNames = {
        book: 'المجلد الرئيسي',
        drafts: 'المسودات والأفكار السريعة',
        archive: 'الأرشيف والمفرغات'
      };
      try {
        const cf = JSON.parse(readVal('vienix_custom_folders') || '[]');
        if (Array.isArray(cf)) {
          cf.forEach(f => { if (f && f.key && f.name) folderNames[f.key] = f.name; });
        }
        const ov = JSON.parse(readVal('vienix_folder_name_overrides') || '{}');
        if (ov && typeof ov === 'object') {
          Object.keys(ov).forEach(k => { if (ov[k]) folderNames[k] = ov[k]; });
        }
      } catch (_) {}

      const entries = [];
      const isRawAutoOrImgTitle = (t) => {
        const s = String(t || '').trim();
        return !s || s === 'فارغة' || /^!\[/.test(s) || /^<img/i.test(s) || /^ملف\s*\d+$/.test(s) || /^حجرة\s*\d+$/.test(s);
      };

      // 1. Collect Chambers 1..7
      for (let ch = 1; ch <= 7; ch++) {
        const content = readVal('vienix_chamber_' + ch, 'yaser_chamber_' + ch) || '';
        const norm = String(content).replace(/\r\n/g, '\n').trim();
        if (!norm) continue;
        let meta = {};
        try { meta = JSON.parse(readVal('vienix_chamber_meta_' + ch, 'yaser_chamber_meta_' + ch) || '{}') || {}; } catch (_) {}
        const title = (meta.customTitle || '').trim() || `حجرة ${ch}`;
        entries.push({
          uid: `ch:${ch}`,
          kind: 'chamber',
          chNum: ch,
          folderKey: 'book',
          folderName: folderNames.book,
          title,
          content,
          norm,
          updatedAt: Number(meta.updatedAt) || 0
        });
      }

      // 2. Collect all vienix_folder_files_*
      const fkSet = new Set();
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith('vienix_folder_files_')) fkSet.add(k);
        }
      } catch (_) {}
      if (window.VienixIDB && window.VienixIDB.memoryCache) {
        Object.keys(window.VienixIDB.memoryCache).forEach(k => {
          if (k && k.startsWith('vienix_folder_files_')) fkSet.add(k);
        });
      }

      fkSet.forEach(fk => {
        const folderKey = fk.replace('vienix_folder_files_', '');
        let arr = [];
        try {
          const raw = readVal(fk);
          arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch (_) { arr = []; }
        if (!Array.isArray(arr)) return;
        arr.forEach((f, idx) => {
          if (!f) return;
          const content = f.content || '';
          const norm = String(content).replace(/\r\n/g, '\n').trim();
          entries.push({
            uid: `file:${folderKey}:${f.id || idx}`,
            kind: 'folder-file',
            fk,
            folderKey,
            folderName: folderNames[folderKey] || folderKey,
            fileId: f.id || '',
            num: f.num || (idx + 1),
            title: f.title || `ملف ${f.num || (idx + 1)}`,
            content,
            norm,
            updatedAt: Number(f.updatedAt) || Number(f.createdAt) || 0
          });
        });
      });

      const scoreEntry = (it) => {
        let score = 0;
        if (it.kind === 'folder-file' && it.folderKey !== 'book') score += 4;
        else if (it.kind === 'folder-file') score += 2;
        if (!isRawAutoOrImgTitle(it.title)) score += 8;
        return score;
      };
      const sortKeepFirst = (a, b) => {
        const sa = scoreEntry(a);
        const sb = scoreEntry(b);
        if (sa !== sb) return sb - sa;
        if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
        return a.uid.localeCompare(b.uid);
      };

      const groups = [];
      const removedUids = new Set();

      // Pass A: Exact file.id duplicates across different folders
      const byFileId = new Map();
      entries.forEach(it => {
        if (it.kind === 'folder-file' && it.fileId) {
          if (!byFileId.has(it.fileId)) byFileId.set(it.fileId, []);
          byFileId.get(it.fileId).push(it);
        }
      });
      byFileId.forEach(list => {
        if (list.length < 2) return;
        list.sort(sortKeepFirst);
        const keepItem = list[0];
        const removeItems = list.slice(1);
        removeItems.forEach(r => removedUids.add(r.uid));
        groups.push({ reason: 'id', keepItem, removeItems });
      });

      // Pass B: Identical non-empty content across folders or chambers (pre-edit + post-edit copies)
      const byNorm = new Map();
      entries.forEach(it => {
        if (removedUids.has(it.uid) || !it.norm) return;
        if (!byNorm.has(it.norm)) byNorm.set(it.norm, []);
        byNorm.get(it.norm).push(it);
      });
      byNorm.forEach(list => {
        if (list.length < 2) return;
        list.sort(sortKeepFirst);
        const keepItem = list[0];
        const removeItems = list.slice(1);
        removeItems.forEach(r => removedUids.add(r.uid));
        groups.push({ reason: 'content', keepItem, removeItems });
      });

      const duplicateCount = groups.reduce((sum, g) => sum + g.removeItems.length, 0);
      return { groups, duplicateCount, hasDuplicates: duplicateCount > 0 };
    },

    runDuplicateNotesCleanup: async function (analysis) {
      const targetAnalysis = analysis || this.analyzeDuplicateNotes();
      if (!targetAnalysis.hasDuplicates) return { removedCount: 0, keptCount: 0 };

      this.createSilentBackup();

      if (window.VienixIDB && typeof window.VienixIDB.openDB === 'function') {
        try { await window.VienixIDB.openDB(); } catch (_) {}
      }
      const idbActive = !!(window.VienixIDB && window.VienixIDB.isReady && window.VienixIDB.db);

      const removeFolderFilesByFk = new Map();
      const removeChamberNums = new Set();
      targetAnalysis.groups.forEach(g => {
        g.removeItems.forEach(r => {
          if (r.kind === 'chamber') {
            removeChamberNums.add(r.chNum);
          } else if (r.kind === 'folder-file') {
            if (!removeFolderFilesByFk.has(r.fk)) removeFolderFilesByFk.set(r.fk, new Set());
            removeFolderFilesByFk.get(r.fk).add(r.uid);
          }
        });
      });

      const batchWrites = new Map();
      const lsWrites = [];

      const writeKey = (k, val, lsLimit = 40000) => {
        const strVal = typeof val === 'string' ? val : JSON.stringify(val);
        batchWrites.set(k, strVal);
        const isOverflowCh = /^(?:vienix|yaser)_chamber_(?:meta_)?(\d+)$/.test(k) &&
          parseInt(k.match(/(\d+)$/)[1], 10) >= 8;
        const isDupYaser = idbActive && /^yaser_(?:chamber_|md_content)/.test(k);
        if (!isOverflowCh && !isDupYaser && strVal.length < lsLimit) {
          lsWrites.push([k, strVal]);
        } else {
          try { localStorage.removeItem(k); } catch (_) {}
        }
      };

      const readRaw = (k, leg) => {
        if (window.VienixIDB && typeof window.VienixIDB.getSync === 'function') {
          const v = window.VienixIDB.getSync(k, leg);
          if (v !== null && v !== undefined) return v;
        }
        try { return localStorage.getItem(k) || (leg ? localStorage.getItem(leg) : null); } catch (_) { return null; }
      };

      removeChamberNums.forEach(ch => {
        writeKey('vienix_chamber_' + ch, '');
        writeKey('yaser_chamber_' + ch, '');
        if (ch === 1) {
          writeKey('vienix_md_content', '');
          writeKey('yaser_md_content', '');
        }
        let meta = {};
        try { meta = JSON.parse(readRaw('vienix_chamber_meta_' + ch, 'yaser_chamber_meta_' + ch) || '{}') || {}; } catch (_) {}
        meta.customTitle = '';
        meta.words = 0;
        meta.chars = 0;
        meta.folder = 'book';
        meta.updatedAt = Date.now();
        writeKey('vienix_chamber_meta_' + ch, JSON.stringify(meta));
        writeKey('yaser_chamber_meta_' + ch, JSON.stringify(meta));
      });

      removeFolderFilesByFk.forEach((rmUids, fk) => {
        const folderKey = fk.replace('vienix_folder_files_', '');
        let arr = [];
        try {
          const raw = readRaw(fk);
          arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch (_) { arr = []; }
        if (!Array.isArray(arr)) return;
        const filtered = arr.filter((f, idx) => !rmUids.has(`file:${folderKey}:${(f && f.id) || idx}`));
        writeKey(fk, JSON.stringify(filtered), 35000);
      });

      // Reset activeExplorerFile if the active file itself was among removed duplicate copies
      try {
        const rawActExp = readRaw('vienix_active_explorer_file');
        if (rawActExp) {
          const actExp = typeof rawActExp === 'string' ? JSON.parse(rawActExp) : rawActExp;
          if (actExp && actExp.folderKey && actExp.fileId) {
            const actFk = 'vienix_folder_files_' + actExp.folderKey;
            const actRmSet = removeFolderFilesByFk.get(actFk);
            if (actRmSet && actRmSet.has(`file:${actExp.folderKey}:${actExp.fileId}`)) {
              try { localStorage.removeItem('vienix_active_explorer_file'); } catch (_) {}
              if (window.VienixIDB && typeof window.VienixIDB.remove === 'function') {
                await window.VienixIDB.remove('vienix_active_explorer_file');
              }
              writeKey('vienix_active_chamber', '1');
              writeKey('yaser_active_chamber', '1');
            }
          }
        }
      } catch (_) {}

      for (const [k, v] of lsWrites) {
        try { localStorage.setItem(k, v); } catch (_) {}
      }
      if (window.VienixIDB && typeof window.VienixIDB.setBatch === 'function') {
        await window.VienixIDB.setBatch(Array.from(batchWrites.entries()));
      } else if (window.VienixIDB && typeof window.VienixIDB.set === 'function') {
        await Promise.all(Array.from(batchWrites.entries()).map(([k, v]) => window.VienixIDB.set(k, v)));
      }

      try { localStorage.setItem('vienix_drive_pending_sync', 'true'); } catch (_) {}
      sessionStorage.setItem('vienix_dedupe_success_flash', JSON.stringify({
        removedCount: targetAnalysis.duplicateCount,
        groupsCount: targetAnalysis.groups.length
      }));
      sessionStorage.setItem('vienix_just_restored', 'true');
      window.location.reload();
      return { removedCount: targetAnalysis.duplicateCount, keptCount: targetAnalysis.groups.length };
    },

    promptDuplicateNotesCleanup: function () {
      const analysis = this.analyzeDuplicateNotes();
      if (!analysis.hasDuplicates) {
        this.showCustomModal({
          title: 'لا توجد ملفات مكررة ✨',
          icon: '🔍',
          content: '<p style="color:var(--text-secondary);">تم فحص جميع الحجرات والمجلدات: لا توجد أي ملفات مكررة.</p>',
          confirmText: 'ممتاز'
        });
        return;
      }

      const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m]));
      const rowsHtml = analysis.groups.map((g, idx) => {
        const keepLoc = escHtml(`${g.keepItem.folderName} • ${g.keepItem.title}`);
        const rmList = g.removeItems.map(r => `<li>🗑️ <strong>${escHtml(r.title)}</strong> <span style="color:var(--text-muted); font-size:0.78rem;">(${escHtml(r.folderName)})</span></li>`).join('');
        return `
          <div style="padding:10px; border-bottom:1px solid var(--border-color); font-size:0.82rem;">
            <div style="font-weight:700; color:#10b981; margin-bottom:4px;">${idx + 1}. الإبقاء على ✅: ${keepLoc}</div>
            <ul style="margin:0; padding-right:18px; color:#ef4444; list-style:none;">${rmList}</ul>
          </div>
        `;
      }).join('');

      this.showCustomModal({
        title: `العثور على (${analysis.duplicateCount}) نسخة مكررة`,
        icon: '🧩',
        content: `
          <p style="color:var(--text-secondary); margin-bottom:10px; font-size:0.85rem;">
            تم العثور على ملفات مكررة متطابقة المحتوى أو المعرّف. سيتم الاحتفاظ بالنسخة الأحدث/المسمّاة بوضوح وإزالة النسخ الزائدة فقط (مع حفظ نسخة احتياطية مؤقتة تلقائياً):
          </p>
          <div style="max-height:240px; overflow-y:auto; border:1px solid var(--border-color); border-radius:8px; background:var(--bg-canvas);">
            ${rowsHtml}
          </div>
        `,
        confirmText: `إزالة (${analysis.duplicateCount}) نسخة مكررة الآن`,
        confirmColor: '#ef4444',
        cancelText: 'إلغاء',
        onConfirm: async () => {
          await this.runDuplicateNotesCleanup(analysis);
        }
      });
    },

    handleQuotaExceeded: function (failedKey, error) {
      // If IndexedDB is active and healthy, silently offload duplicate localStorage keys instead of blocking UI
      if (window.VienixIDB && window.VienixIDB.isReady && window.VienixIDB.db) {
        console.warn('[VienixStorage] LocalStorage full while IndexedDB is active; offloading redundant LS copies for:', failedKey);
        if (typeof window.VienixIDB.cleanupRedundantLocalStorage === 'function') {
          window.VienixIDB.cleanupRedundantLocalStorage().then(() => this.updateStatusMeter());
        }
        return;
      }

      console.error('[VienixStorage] LocalStorage Quota Exceeded on key:', failedKey, error);

      // Force meter update to danger state
      this.updateStatusMeter();

      // Check if alert banner already visible
      let banner = document.getElementById('vienix-quota-alert-banner');
      if (banner) return;

      banner = document.createElement('div');
      banner.id = 'vienix-quota-alert-banner';
      banner.className = 'vienix-quota-alert-banner';
      banner.innerHTML = `
        <div class="quota-banner-inner">
          <div class="quota-banner-icon">🚨</div>
          <div class="quota-banner-text">
            <strong>تحذير حرج: ذاكرة المتصفح ممتلئة بالكامل (Storage Full)!</strong>
            <span>تعذر حفظ التعديل الأخير في الذاكرة المحلية. يرجى تصدير نسخة احتياطية فوراً لحفظ عملك وتفريغ بعض الصور أو النصوص.</span>
          </div>
          <div class="quota-banner-actions">
            <button class="quota-banner-btn-backup" onclick="VienixStorage.exportBackup()">
              💾 تصدير نسخة احتياطية الآن
            </button>
            <button class="quota-banner-btn-close" onclick="document.getElementById('vienix-quota-alert-banner').remove()">
              ✕
            </button>
          </div>
        </div>
      `;
      document.body.prepend(banner);
    },

    // ─────────────────────────────────────────────────────────────
    // 7. GENERIC REUSABLE MODAL DIALOG
    // ─────────────────────────────────────────────────────────────
    showCustomModal: function (options) {
      let overlay = document.getElementById('vienix-custom-modal-overlay');
      if (overlay) overlay.remove();

      overlay = document.createElement('div');
      overlay.id = 'vienix-custom-modal-overlay';
      overlay.className = 'vienix-custom-modal-overlay active';

      overlay.innerHTML = `
        <div class="vienix-custom-modal" onclick="event.stopPropagation()">
          <div class="vienix-custom-modal-header">
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-size:1.4rem;">${options.icon || 'ℹ️'}</span>
              <h3 style="margin:0; font-size:1.05rem; font-weight:700;">${options.title}</h3>
            </div>
            <button class="vienix-custom-modal-close" onclick="document.getElementById('vienix-custom-modal-overlay').remove()">&times;</button>
          </div>
          <div class="vienix-custom-modal-body">
            ${options.content}
          </div>
          <div class="vienix-custom-modal-footer">
            ${options.cancelText ? `<button class="btn btn-ghost" id="vienix-custom-modal-cancel-btn">${options.cancelText}</button>` : ''}
            <button class="btn btn-primary" id="vienix-custom-modal-confirm-btn" style="${options.confirmColor ? `background:${options.confirmColor}; border-color:${options.confirmColor};` : ''}">
              ${options.confirmText || 'موافق'}
            </button>
          </div>
        </div>
      `;

      document.body.appendChild(overlay);

      const confirmBtn = document.getElementById('vienix-custom-modal-confirm-btn');
      confirmBtn.addEventListener('click', () => {
        overlay.remove();
        if (typeof options.onConfirm === 'function') {
          options.onConfirm();
        }
      });

      const cancelBtn = document.getElementById('vienix-custom-modal-cancel-btn');
      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => {
          overlay.remove();
          if (typeof options.onCancel === 'function') {
            options.onCancel();
          }
        });
      }
    },

    // ─────────────────────────────────────────────────────────────
    // 8. INITIALIZATION
    // ─────────────────────────────────────────────────────────────
    init: function () {
      // 1. Initial meter update
      this.updateStatusMeter();

      // 2. Check for post-restore flash notification
      if (sessionStorage.getItem('vienix_restore_success_flash')) {
        sessionStorage.removeItem('vienix_restore_success_flash');
        setTimeout(() => {
          this.showCustomModal({
            title: 'تمت استعادة بيئة العمل بنجاح! 🚀',
            icon: '✅',
            content: '<p style="color:var(--text-secondary);">تم استرجاع كافة الحجرات والمجلدات والملفات والإعدادات بنجاح من نسختك الاحتياطية، ومحررك جاهز للعمل الآن بكامل بياناتك.</p>',
            confirmText: 'رائع، فلنبدأ'
          });
        }, 300);
      }

      // 2b. Check for post-merge flash notification
      const mergeFlash = sessionStorage.getItem('vienix_merge_success_flash');
      if (mergeFlash) {
        sessionStorage.removeItem('vienix_merge_success_flash');
        try {
          const info = JSON.parse(mergeFlash);
          setTimeout(() => {
            this.showCustomModal({
              title: 'تم دمج مساحة العمل بنجاح! 🔀✅',
              icon: '🔀',
              content: `
                <p style="color:var(--text-secondary); margin-bottom:12px;">تم دمج بياناتك بذكاء:</p>
                <div style="background:var(--bg-canvas); border:1px solid var(--border-color); border-radius:8px; padding:12px; font-size:0.85rem; line-height:1.8;">
                  <div>☁️ حجرات تم تحديثها من السحابة: <strong style="color:var(--accent-color);">${info.mergedFromCloud}</strong></div>
                  <div>📱 حجرات محلية تم الاحتفاظ بها: <strong style="color:#10b981;">${info.keptLocal}</strong></div>
                </div>
                ${info.keptLocal > 0 ? '<p style="color:var(--text-muted); font-size:0.8rem; margin-top:10px;">💡 سيتم رفع الحجرات المحلية إلى السحابة تلقائياً خلال لحظات لضمان تطابق كامل.</p>' : ''}
              `,
              confirmText: 'ممتاز!'
            });
          }, 400);
        } catch (e) {}
      }

      // 2c. Check for post-deduplication flash notification
      const dedupeFlash = sessionStorage.getItem('vienix_dedupe_success_flash');
      if (dedupeFlash) {
        sessionStorage.removeItem('vienix_dedupe_success_flash');
        try {
          const dInfo = JSON.parse(dedupeFlash);
          setTimeout(() => {
            if (window.showToast) {
              window.showToast(`تمت إزالة ${dInfo.removedCount || 0} نسخة مكررة بأمان مع الإبقاء على النسخ الأساسية ✨`, 'success', 3500);
            }
          }, 350);
        } catch (e) {}
      }

      // 3. Periodic check every 45 seconds to catch external tab modifications
      setInterval(() => {
        this.updateStatusMeter();
      }, 45000);
    }
  };

  // Expose to window
  window.VienixStorage = VienixStorage;

  // Global helper for opening settings to specific tab
  window.openSettingsModalToTab = function (tabId) {
    if (typeof window.openSettingsModal === 'function') {
      window.openSettingsModal();
      if (typeof window.switchSettingsTab === 'function') {
        window.switchSettingsTab(tabId);
      }
    }
  };

  // Global shortcuts for direct menu buttons
  window.exportFullWorkspaceBackup = function () {
    VienixStorage.exportBackup();
  };

  window.triggerRestoreWorkspaceBackup = function () {
    VienixStorage.triggerRestore();
  };

  // Auto-init on DOMContentLoaded or immediate if already loaded
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => VienixStorage.init());
  } else {
    VienixStorage.init();
  }

})();
