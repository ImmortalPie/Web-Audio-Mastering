/**
 * Local Batch Folder mastering UI & controller.
 * Processes a local folder of audio files sequentially using the app's DSP pipeline
 * and saves mastered WAVs to a chosen output folder (or browser downloads).
 */

let initialized = false;

export function initBatchMastering() {
  if (initialized) return;
  initialized = true;

  let batchRunning = false;
  let batchCancelRequested = false;
  let batchExportWaiter = null;
  let batchLocalFiles = [];

  // Track WAV blobs created by the app during batch runs
  const wavBlobsByUrl = new Map();
  const origCreateObjectURL = URL.createObjectURL.bind(URL);
  const origRevokeObjectURL = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (obj) => {
    const url = origCreateObjectURL(obj);
    if (obj instanceof Blob && obj.type === 'audio/wav') {
      wavBlobsByUrl.set(url, obj);
    }
    return url;
  };
  URL.revokeObjectURL = (url) => {
    wavBlobsByUrl.delete(url);
    return origRevokeObjectURL(url);
  };

  const origAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (...args) {
    if (
      batchRunning &&
      batchExportWaiter &&
      this.download &&
      typeof this.href === 'string' &&
      this.href.startsWith('blob:')
    ) {
      const blob = wavBlobsByUrl.get(this.href);
      if (blob) {
        const waiter = batchExportWaiter;
        batchExportWaiter = null;
        if (!waiter.dirHandle) {
          origAnchorClick.apply(this, args);
        }
        waiter.resolve({ blob, filename: this.download });
        return;
      }
    }
    return origAnchorClick.apply(this, args);
  };

  const headerExport = document.querySelector('.header-export');
  const processBtn = document.getElementById('processBtn');
  const fileInputEl = document.getElementById('fileInput');
  const fileNameEl = document.getElementById('fileName');
  const loadingModalEl = document.getElementById('loadingModal');

  let batchToggleBtn = null;
  if (headerExport && processBtn) {
    batchToggleBtn = document.createElement('button');
    batchToggleBtn.type = 'button';
    batchToggleBtn.id = 'batchToggleBtn';
    batchToggleBtn.className = 'batch-toggle-btn';
    batchToggleBtn.textContent = '📁 Batch Folder';
    batchToggleBtn.title = 'Batch master an entire local folder of audio files';
    headerExport.insertBefore(batchToggleBtn, processBtn);
  }

  let batchPanel = null;
  let batchLocalInput = null;
  let batchLocalBtn = null;
  let batchDefaultsCheck = null;
  let batchStartBtn = null;
  let batchStopBtn = null;
  let batchProgressWrap = null;
  let batchProgressText = null;
  let batchBarFill = null;
  let batchListEl = null;

  const showBanner = (text, variant = 'info') => {
    let el = document.getElementById('batchBanner');
    if (!el) {
      el = document.createElement('div');
      el.id = 'batchBanner';
      el.className = 'batch-banner';
      const main = document.querySelector('.main-content');
      if (main) main.prepend(el);
    }
    el.className = `batch-banner ${variant === 'success' ? 'success' : variant === 'error' ? 'error' : ''}`;
    el.textContent = text;
  };

  const hideBanner = () => {
    const el = document.getElementById('batchBanner');
    if (el) el.classList.add('hidden');
  };

  const ensureBatchPanel = () => {
    if (batchPanel) return batchPanel;
    const main = document.querySelector('.main-content');
    if (!main) return null;

    batchPanel = document.createElement('section');
    batchPanel.id = 'batchPanel';
    batchPanel.className = 'batch-panel hidden';
    batchPanel.innerHTML = `
      <div class="batch-head">
        <div class="batch-title">📁 Batch Master Local Folder</div>
        <button type="button" id="batchCloseBtn" class="batch-close" title="Close batch panel" aria-label="Close">✕</button>
      </div>
      <div class="batch-controls">
        <button type="button" id="batchLocalBtn" class="batch-btn" title="Pick a folder of audio files from your computer">📂 Pick Local Folder</button>
        <input type="file" id="batchLocalInput" webkitdirectory directory multiple accept="audio/*,.mp3,.wav,.flac,.aac,.m4a,.mp4,.ogg" hidden />
        <button type="button" id="batchStartBtn" class="batch-btn primary" disabled>▶ Start Batch</button>
        <button type="button" id="batchStopBtn" class="batch-btn danger" disabled>⏹ Stop</button>
      </div>
      <div class="batch-options">
        <label class="batch-check" title="Reset Quick Fix, Stereo, Polish, Loudness, Studio 48kHz/24-bit, and AI Fix EQ to default before starting">
          <input type="checkbox" id="batchDefaultsCheck" checked />
          <span>Use default settings (AI Fix EQ + Studio 48kHz/24-bit)</span>
        </label>
      </div>
      <div id="batchProgressWrap" class="batch-progress-wrap" style="display:none;">
        <div class="batch-progress-text">
          <span id="batchProgressText">Ready</span>
          <span id="batchProgressPct">0%</span>
        </div>
        <div class="batch-bar"><div id="batchBarFill" class="batch-bar-fill"></div></div>
        <div id="batchListEl" class="batch-list"></div>
      </div>
    `;

    const existingBanner = document.getElementById('batchBanner');
    if (existingBanner && existingBanner.parentNode === main) {
      existingBanner.after(batchPanel);
    } else {
      main.prepend(batchPanel);
    }

    batchLocalInput = batchPanel.querySelector('#batchLocalInput');
    batchLocalBtn = batchPanel.querySelector('#batchLocalBtn');
    batchDefaultsCheck = batchPanel.querySelector('#batchDefaultsCheck');
    batchStartBtn = batchPanel.querySelector('#batchStartBtn');
    batchStopBtn = batchPanel.querySelector('#batchStopBtn');
    batchProgressWrap = batchPanel.querySelector('#batchProgressWrap');
    batchProgressText = batchPanel.querySelector('#batchProgressText');
    batchBarFill = batchPanel.querySelector('#batchBarFill');
    batchListEl = batchPanel.querySelector('#batchListEl');

    batchPanel.querySelector('#batchCloseBtn').addEventListener('click', () => {
      if (batchRunning) return;
      toggleBatchPanel(false);
    });

    batchLocalBtn.addEventListener('click', () => {
      if (batchRunning) return;
      batchLocalInput.value = '';
      batchLocalInput.click();
    });

    batchLocalInput.addEventListener('change', () => {
      const audioRe = /\.(mp3|wav|flac|aac|m4a|mp4|ogg)$/i;
      const picked = Array.from(batchLocalInput.files || [])
        .filter((f) => audioRe.test(f.name))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      if (!picked.length) {
        batchLocalFiles = [];
        batchStartBtn.disabled = true;
        showBanner('No supported audio files found in that folder.', 'error');
        return;
      }
      batchLocalFiles = picked;
      const folderLabel = (picked[0].webkitRelativePath || '').split('/')[0] || 'Local folder';
      batchLocalBtn.textContent = `📂 ${folderLabel} (${picked.length})`;
      batchStartBtn.disabled = false;
      hideBanner();
    });

    batchStartBtn.addEventListener('click', () => {
      runBatchMastering();
    });

    batchStopBtn.addEventListener('click', () => {
      if (!batchRunning) return;
      batchCancelRequested = true;
      batchStopBtn.disabled = true;
      if (batchProgressText) {
        batchProgressText.textContent = 'Stopping after current step…';
      }
      const modalCancelBtn = document.getElementById('modalCancelBtn');
      if (modalCancelBtn && !modalCancelBtn.classList.contains('hidden') && !modalCancelBtn.disabled) {
        modalCancelBtn.click();
      }
    });

    return batchPanel;
  };

  const toggleBatchPanel = (open) => {
    ensureBatchPanel();
    if (!batchPanel) return;
    const nextOpen = typeof open === 'boolean' ? open : batchPanel.classList.contains('hidden');
    batchPanel.classList.toggle('hidden', !nextOpen);
    if (batchToggleBtn) batchToggleBtn.classList.toggle('active', nextOpen);
  };

  if (batchToggleBtn) {
    batchToggleBtn.addEventListener('click', () => {
      toggleBatchPanel();
    });
  }

  const applyDefaultMasteringSettings = () => {
    const setCheck = (id, checked) => {
      const el = document.getElementById(id);
      if (el && el.checked !== checked) {
        el.checked = checked;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };
    const setRange = (id, value) => {
      const el = document.getElementById(id);
      if (el && String(el.value) !== String(value)) {
        el.value = String(value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };

    setCheck('glueCompression', false);
    setCheck('deharsh', true);
    setCheck('cleanLowEnd', true);
    setCheck('addPunch', true);
    setRange('stereoWidth', 100);
    setCheck('centerBass', true);
    setCheck('cutMud', false);
    setCheck('addAir', true);
    setCheck('tapeWarmth', true);
    setCheck('normalizeLoudness', true);
    setRange('targetLufs', -14);
    setCheck('truePeakLimit', true);
    setCheck('levelMatchBtn', false);

    const studioBtn = document.querySelector('.output-preset-btn[data-preset="studio"]');
    if (studioBtn) studioBtn.click();

    const aiFixBtn = document.querySelector('.preset-btn[data-preset="aifix"]');
    if (aiFixBtn) aiFixBtn.click();
  };

  const waitForCondition = (predicate, timeoutMs = 120_000, intervalMs = 80) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (batchCancelRequested) {
          reject(new Error('Batch stopped by user'));
          return;
        }
        if (predicate()) {
          resolve();
          return;
        }
        if (Date.now() - started > timeoutMs) {
          reject(new Error('Timed out waiting for mastering step'));
          return;
        }
        setTimeout(tick, intervalMs);
      };
      tick();
    });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const injectFileIntoApp = (file) => {
    if (!fileInputEl) throw new Error('Mastering file input not ready');
    if (fileNameEl) fileNameEl.textContent = '__batch_loading__';
    const dt = new DataTransfer();
    dt.items.add(file);
    fileInputEl.files = dt.files;
    fileInputEl.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const renderBatchRowStatus = (idx, statusText, cls = '') => {
    const row = batchListEl?.querySelector(`[data-batch-idx="${idx}"]`);
    if (!row) return;
    row.className = `batch-item ${cls}`.trim();
    const st = row.querySelector('.batch-item-status');
    if (st) st.textContent = statusText;
    row.scrollIntoView({ block: 'nearest' });
  };

  const runBatchMastering = async () => {
    if (batchRunning) return;
    if (!batchLocalFiles.length) {
      showBanner('Pick a local folder of audio files first.', 'error');
      return;
    }

    let outputDirHandle = null;
    if (typeof window.showDirectoryPicker === 'function') {
      try {
        outputDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      } catch (err) {
        if (err?.name === 'AbortError') return;
        outputDirHandle = null;
      }
    }

    const useDefaults = batchDefaultsCheck ? batchDefaultsCheck.checked : true;
    if (useDefaults) {
      applyDefaultMasteringSettings();
    }

    const items = batchLocalFiles.map((f) => ({ title: f.name, file: f }));

    batchRunning = true;
    batchCancelRequested = false;
    batchStartBtn.disabled = true;
    batchStopBtn.disabled = false;
    batchLocalBtn.disabled = true;
    batchDefaultsCheck.disabled = true;
    hideBanner();

    batchProgressWrap.style.display = 'block';
    const pctEl = document.getElementById('batchProgressPct');
    batchListEl.innerHTML = items
      .map(
        (item, idx) => `
        <div class="batch-item" data-batch-idx="${idx}">
          <span class="batch-item-name">${item.title.replace(/</g, '&lt;')}</span>
          <span class="batch-item-status">Queued</span>
        </div>
      `,
      )
      .join('');

    let doneCount = 0;
    let errorCount = 0;
    let processedSoFar = 0;

    const updateOverallProgress = (label) => {
      const pct = Math.round((processedSoFar / items.length) * 100);
      if (batchProgressText) batchProgressText.textContent = label;
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (batchBarFill) batchBarFill.style.width = `${pct}%`;
    };

    try {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (batchCancelRequested) {
          renderBatchRowStatus(i, 'Stopped', 'skipped');
          continue;
        }

        updateOverallProgress(`(${i + 1}/${items.length}) ${item.title} — Loading audio…`);
        renderBatchRowStatus(i, '⏳ Loading…', 'running');

        try {
          const expectedDisplayName = item.file.name.substring(0, 100);
          injectFileIntoApp(item.file);

          await waitForCondition(
            () =>
              fileNameEl &&
              fileNameEl.textContent === expectedDisplayName &&
              processBtn &&
              !processBtn.disabled &&
              (!loadingModalEl || loadingModalEl.classList.contains('hidden')),
            90_000,
          );

          if (batchCancelRequested) throw new Error('Stopped');

          updateOverallProgress(`(${i + 1}/${items.length}) ${item.title} — Mastering WAV…`);
          renderBatchRowStatus(i, '🎛 Mastering…', 'running');

          const exportPromise = new Promise((resolve, reject) => {
            batchExportWaiter = { resolve, reject, dirHandle: outputDirHandle };
          });

          processBtn.click();

          const exported = await Promise.race([
            exportPromise,
            waitForCondition(() => false, 300_000),
          ]);

          await waitForCondition(
            () =>
              processBtn &&
              !processBtn.disabled &&
              (!loadingModalEl || loadingModalEl.classList.contains('hidden')),
            30_000,
          ).catch(() => {});
          await sleep(180);

          if (outputDirHandle) {
            updateOverallProgress(`(${i + 1}/${items.length}) ${item.title} — Saving…`);
            renderBatchRowStatus(i, '💾 Saving…', 'running');
            const safeName = (exported.filename || `${item.title}_mastered.wav`).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
            const fileHandle = await outputDirHandle.getFileHandle(safeName, { create: true });
            const writable = await fileHandle.createWritable();
            await writable.write(exported.blob);
            await writable.close();
            renderBatchRowStatus(i, '✓ Saved', 'done');
          } else {
            renderBatchRowStatus(i, '✓ Downloaded', 'done');
          }

          doneCount += 1;
        } catch (err) {
          batchExportWaiter = null;
          if (batchCancelRequested) {
            renderBatchRowStatus(i, 'Stopped', 'skipped');
            break;
          }
          errorCount += 1;
          renderBatchRowStatus(i, `✕ ${err?.message || 'Failed'}`, 'error');
          await sleep(400);
        }

        processedSoFar += 1;
        updateOverallProgress(`Finished ${processedSoFar}/${items.length}`);
      }

      const summaryParts = [];
      if (doneCount) summaryParts.push(`${doneCount} mastered`);
      if (errorCount) summaryParts.push(`${errorCount} failed`);
      const summaryText = batchCancelRequested
        ? `Batch stopped (${summaryParts.join(', ') || 'none completed'})`
        : `✓ Batch complete: ${summaryParts.join(', ')}`;

      updateOverallProgress(summaryText);
      showBanner(summaryText, errorCount > 0 && doneCount === 0 ? 'error' : 'success');
    } finally {
      batchExportWaiter = null;
      batchRunning = false;
      batchCancelRequested = false;
      batchStartBtn.disabled = !batchLocalFiles.length;
      batchStopBtn.disabled = true;
      batchLocalBtn.disabled = false;
      batchDefaultsCheck.disabled = false;
    }
  };
}
