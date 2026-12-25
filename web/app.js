// DSP Worker Interface
import { initDSPWorker, getDSPWorker } from './workers/worker-interface.js';

// DSP modules
import {
  measureLUFS,
  findTruePeak,
  normalizeToLUFS,
  detectDCOffsetBuffer,
  removeDCOffset,
  getDCOffsetSeverity
} from './lib/dsp/index.js';

// Presets
import { eqPresets, outputPresets } from './lib/presets/index.js';

// UI modules
import {
  // Controls
  targetLufsDb,
  getCurrentSettings,
  getExportSettings,
  initFaders,
  faders,
  setupEQPresets,
  setupOutputPresets,
  updateOutputPresetButtons,
  setTargetLufs,
  // Meters & Transport
  meterState,
  startMeter,
  stopMeter,
  playerState,
  formatTime,
  updatePlayPauseIcon,
  // Encoder & Renderer
  encodeWAVAsync,
  renderOffline,
  renderToAudioBuffer,
  resampleAudioBuffer,
  // Waveform
  initWaveSurfer,
  destroyWaveSurfer,
  updateWaveSurferProgress,
  updateWaveformBuffer,
  showOriginalWaveform
} from './ui/index.js';
import { spectrogram } from './ui/spectrogram.js';
import { initBatchMastering } from './ui/batch.js';

// ============================================================================
// Application State
// ============================================================================

let currentFile = null;

const audioNodes = {
  context: null,
  source: null,
  buffer: null,
  analyser: null,
  analyserL: null,
  analyserR: null,
  meterSplitter: null,
  directMeterUpmix: null,
  gain: null
};

const fileState = {
  selectedFilePath: null,
  originalBuffer: null,          // Decoded input audio (DC offset removed)
  originalLufs: null,
  originalTruePeak: null,
  originalSampleRate: null,
  normalizedBuffer: null,        // Lazy LUFS-normalized copy (only built when Lvl Match is ON)
  normalizedTargetLufs: null,
  dcOffset: null,                // { percent, severity, removed }
  cachedRenderBuffer: null,      // Full-chain mastered preview/export buffer
  cachedRenderLufs: null,
  cachedRenderSettingsKey: null, // DSP settings fingerprint for instant export reuse
  isRenderingCache: false,
  cacheRenderVersion: 0
};

let isProcessing = false;
let processingCancelled = false;
let processingPromise = null;

// ============================================================================
// DOM Elements
// ============================================================================

const fileInput = document.getElementById('fileInput');
const selectFileBtn = document.getElementById('selectFile');
const changeFileBtn = document.getElementById('changeFile');
const fileZoneContent = document.getElementById('fileZoneContent');
const fileLoaded = document.getElementById('fileLoaded');
const fileName = document.getElementById('fileName');
const fileMeta = document.getElementById('fileMeta');
const dcOffsetBadge = document.getElementById('dcOffsetBadge');
const dropZone = document.getElementById('dropZone');
const processBtn = document.getElementById('processBtn');
const statusMessage = document.getElementById('statusMessage');
const seekBar = document.getElementById('seekBar');
const miniFormat = document.getElementById('mini-format');

// Transport elements
const playBtn = document.getElementById('playBtn');
const stopBtn = document.getElementById('stopBtn');
const bypassBtn = document.getElementById('bypassBtn');
const levelMatchBtn = document.getElementById('levelMatchBtn');
const currentTimeEl = document.getElementById('currentTime');
const durationEl = document.getElementById('duration');

// Settings elements
const normalizeLoudness = document.getElementById('normalizeLoudness');
const truePeakLimit = document.getElementById('truePeakLimit');
const cleanLowEnd = document.getElementById('cleanLowEnd');
const glueCompression = document.getElementById('glueCompression');
const deharsh = document.getElementById('deharsh');
const centerBass = document.getElementById('centerBass');
const cutMud = document.getElementById('cutMud');
const addAir = document.getElementById('addAir');
const tapeWarmth = document.getElementById('tapeWarmth');
const addPunch = document.getElementById('addPunch');
const sampleRate = document.getElementById('sampleRate');
const bitDepth = document.getElementById('bitDepth');
const ditherNoiseShaping = document.getElementById('ditherNoiseShaping');
const ditherNoiseShapingRow = document.getElementById('ditherNoiseShapingRow');
const targetLufsSlider = document.getElementById('targetLufs');
const targetLufsValue = document.getElementById('targetLufsValue');
const stereoWidthSlider = document.getElementById('stereoWidth');
const stereoWidthValue = document.getElementById('stereoWidthValue');
const outputLufsDisplay = document.getElementById('outputLufs');

// Loading modal elements
const loadingModal = document.getElementById('loadingModal');
const loadingText = document.getElementById('loadingText');
const loadingProgressBar = document.getElementById('loadingProgressBar');
const loadingPercent = document.getElementById('loadingPercent');
const modalCancelBtn = document.getElementById('modalCancelBtn');

// Spectrogram elements
const spectroBtn = document.getElementById('spectroBtn');
const spectrogramContainer = document.getElementById('spectrogramContainer');

// ============================================================================
// Helpers
// ============================================================================

let toastTimeout = null;
function showToast(message, type = '', duration = 5000) {
  if (toastTimeout) clearTimeout(toastTimeout);
  statusMessage.textContent = message;
  statusMessage.className = 'status-message' + (type ? ' ' + type : '');
  if (duration > 0) {
    toastTimeout = setTimeout(() => {
      statusMessage.textContent = '';
      statusMessage.className = 'status-message';
    }, duration);
  }
}

function showLoadingModal(text, percent, showCancel = false) {
  const numericPercent = Number(percent);
  const clamped = Number.isFinite(numericPercent) ? Math.max(0, Math.min(100, numericPercent)) : 0;
  const displayPercent = Math.round(clamped);

  loadingModal.classList.remove('hidden');
  loadingText.textContent = text;
  loadingProgressBar.style.width = `${displayPercent}%`;
  loadingPercent.textContent = `${displayPercent}%`;
  modalCancelBtn.classList.toggle('hidden', !showCancel);
}

function hideLoadingModal() {
  loadingModal.classList.add('hidden');
  modalCancelBtn.classList.add('hidden');
}

function updateDitherControlState() {
  if (!bitDepth || !ditherNoiseShaping || !ditherNoiseShapingRow) return;
  const is16Bit = (parseInt(bitDepth.value, 10) || 16) === 16;
  ditherNoiseShaping.disabled = !is16Bit;
  ditherNoiseShapingRow.classList.toggle('disabled', !is16Bit);
}

function updateChecklist() {
  miniFormat.classList.toggle('active', fileState.selectedFilePath !== null);
}

/**
 * Deterministic fingerprint of DSP-affecting settings (excludes output format options)
 * so Export WAV can reuse cachedRenderBuffer directly when settings haven't changed.
 */
function getDspSettingsKey(settings) {
  return JSON.stringify({
    inputGain: Number(settings.inputGain) || 0,
    deharsh: !!settings.deharsh,
    addAir: !!settings.addAir,
    tapeWarmth: !!settings.tapeWarmth,
    addPunch: !!settings.addPunch,
    cleanLowEnd: !!settings.cleanLowEnd,
    cutMud: !!settings.cutMud,
    glueCompression: !!settings.glueCompression,
    centerBass: !!settings.centerBass,
    stereoWidth: Number.isFinite(Number(settings.stereoWidth)) ? Number(settings.stereoWidth) : 100,
    eqLow: Number(settings.eqLow) || 0,
    eqLowMid: Number(settings.eqLowMid) || 0,
    eqMid: Number(settings.eqMid) || 0,
    eqHighMid: Number(settings.eqHighMid) || 0,
    eqHigh: Number(settings.eqHigh) || 0,
    normalizeLoudness: !!settings.normalizeLoudness,
    targetLufs: Number(settings.targetLufs),
    truePeakLimit: !!settings.truePeakLimit,
    truePeakCeiling: Number(settings.truePeakCeiling)
  });
}

// ============================================================================
// Spectrogram Setup
// ============================================================================

if (spectroBtn && spectrogramContainer) {
  spectrogram.mount('spectrogramContainer');

  spectroBtn.addEventListener('click', () => {
    spectrogramContainer.classList.toggle('hidden');
    spectroBtn.classList.toggle('active');

    if (!spectrogramContainer.classList.contains('hidden')) {
      spectrogram.start();
    } else {
      spectrogram.stop();
    }
  });
}

// ============================================================================
// Web Audio Playback Graph (Direct Output + Stereo Metering + Spectrogram)
// ============================================================================

function initAudioContext() {
  if (!audioNodes.context) {
    audioNodes.context = new (window.AudioContext || window.webkitAudioContext)();
  }
  return audioNodes.context;
}

async function cleanupAudioContext() {
  spectrogram.stop();
  spectrogram.analyser = null;
  destroyWaveSurfer();

  if (playerState.isPlaying) {
    stopAudio();
  }

  if (audioNodes.context && audioNodes.context.state !== 'closed') {
    try {
      await audioNodes.context.close();
    } catch (e) {
      console.error('Failed to close AudioContext:', e);
      if (audioNodes.context.state !== 'closed') {
        showToast('Warning: Audio system may be unstable. Reload recommended.', 'error', 10000);
      }
    }
    Object.keys(audioNodes).forEach(key => {
      audioNodes[key] = null;
    });
  }
}

function createAudioChain() {
  const ctx = initAudioContext();

  // Main analyser for spectrogram + output path
  audioNodes.analyser = ctx.createAnalyser();
  audioNodes.analyser.fftSize = 2048;
  spectrogram.connect(audioNodes.analyser);
  if (spectrogramContainer && !spectrogramContainer.classList.contains('hidden')) {
    spectrogram.start();
  }

  // Stereo peak metering analysers
  audioNodes.analyserL = ctx.createAnalyser();
  audioNodes.analyserL.fftSize = 2048;
  audioNodes.analyserR = ctx.createAnalyser();
  audioNodes.analyserR.fftSize = 2048;
  audioNodes.meterSplitter = ctx.createChannelSplitter(2);
  audioNodes.meterSplitter.connect(audioNodes.analyserL, 0);
  audioNodes.meterSplitter.connect(audioNodes.analyserR, 1);

  // Explicit 2-channel up-mix into meterSplitter so mono files still drive both L & R meters
  audioNodes.directMeterUpmix = ctx.createGain();
  audioNodes.directMeterUpmix.gain.value = 1.0;
  audioNodes.directMeterUpmix.channelCount = 2;
  audioNodes.directMeterUpmix.channelCountMode = 'explicit';
  audioNodes.directMeterUpmix.channelInterpretation = 'speakers';
  audioNodes.directMeterUpmix.connect(audioNodes.meterSplitter);

  audioNodes.gain = ctx.createGain();
  audioNodes.analyser.connect(audioNodes.gain);
  audioNodes.gain.connect(ctx.destination);
}

function connectSourceToOutput(source) {
  source.connect(audioNodes.analyser);
  if (audioNodes.directMeterUpmix) {
    source.connect(audioNodes.directMeterUpmix);
  }
}

// ============================================================================
// Cached Full-Chain Render (Export-Parity Preview)
// ============================================================================

let cacheRenderTimeout = null;
let cacheRenderQueued = false;
const CACHE_RENDER_DEBOUNCE_MS = 400;

function scheduleRenderToCache() {
  if (!fileState.originalBuffer) return;

  if (cacheRenderTimeout) {
    clearTimeout(cacheRenderTimeout);
  }

  fileState.cacheRenderVersion++;
  const thisVersion = fileState.cacheRenderVersion;

  if (outputLufsDisplay) {
    outputLufsDisplay.textContent = '... LUFS';
  }

  cacheRenderTimeout = setTimeout(async () => {
    cacheRenderTimeout = null;
    if (!fileState.originalBuffer) return;
    if (fileState.isRenderingCache) {
      cacheRenderQueued = true;
      return;
    }

    cacheRenderQueued = false;
    fileState.isRenderingCache = true;

    try {
      const settings = getCurrentSettings();
      const settingsKey = getDspSettingsKey(settings);
      const dspWorker = getDSPWorker();
      let buffer, lufs;

      if (dspWorker && dspWorker.isReady) {
        try {
          const result = await dspWorker.renderFullChain(
            fileState.originalBuffer,
            settings,
            'export',
            (progress) => {
              const percent = Math.round(progress * 100);
              if (outputLufsDisplay && progress < 1) {
                outputLufsDisplay.textContent = `${percent}%`;
              }
            }
          );
          buffer = result.audioBuffer;
          lufs = result.lufs;
        } catch (workerErr) {
          console.warn('[Cache] Worker render failed, falling back to main thread:', workerErr);
          const result = await renderToAudioBuffer(fileState.originalBuffer, settings, 'export');
          buffer = result.buffer;
          lufs = result.lufs;
        }
      } else {
        const result = await renderToAudioBuffer(fileState.originalBuffer, settings, 'export');
        buffer = result.buffer;
        lufs = result.lufs;
      }

      if (thisVersion === fileState.cacheRenderVersion) {
        fileState.cachedRenderBuffer = buffer;
        fileState.cachedRenderLufs = lufs;
        fileState.cachedRenderSettingsKey = settingsKey;

        if (outputLufsDisplay) {
          outputLufsDisplay.textContent = `${lufs.toFixed(1)} LUFS`;
        }

        if (!playerState.isPlaying) {
          audioNodes.buffer = buffer;
        }

        // Keep waveform synced with mastered audio automatically when FX is ON
        if (!playerState.isBypassed) {
          updateWaveformBuffer(buffer);
        }

        playBtn.disabled = false;
        stopBtn.disabled = false;

        // Hot-swap active playback to the newly rendered master buffer
        if (playerState.isPlaying && !playerState.isBypassed && audioNodes.context) {
          const currentTime = audioNodes.context.currentTime - playerState.startTime;
          playerState.pauseTime = Math.max(0, Math.min(currentTime, buffer.duration - 0.001));
          playAudio();
        }
      }
    } catch (err) {
      console.error('[Cache] Render error:', err);
      if (outputLufsDisplay) {
        outputLufsDisplay.textContent = '-- LUFS';
      }
      playBtn.disabled = false;
      stopBtn.disabled = false;
    } finally {
      fileState.isRenderingCache = false;
      if (cacheRenderQueued && fileState.originalBuffer) {
        cacheRenderQueued = false;
        scheduleRenderToCache();
      }
    }
  }, CACHE_RENDER_DEBOUNCE_MS);
}

/**
 * Lazily build the loudness-normalized bypass buffer only when Lvl Match is enabled.
 * Keeps file loading fast and avoids blocking the main thread when Lvl Match is OFF.
 */
let normalizingPromise = null;
async function ensureNormalizedBuffer() {
  if (!fileState.originalBuffer) return null;
  if (fileState.normalizedBuffer && fileState.normalizedTargetLufs === targetLufsDb) {
    return fileState.normalizedBuffer;
  }
  if (normalizingPromise) return normalizingPromise;

  const target = targetLufsDb;
  normalizingPromise = (async () => {
    try {
      const dspWorker = getDSPWorker();
      if (dspWorker && dspWorker.isReady) {
        const res = await dspWorker.normalize(fileState.originalBuffer, target, -1);
        fileState.normalizedBuffer = res.audioBuffer;
      } else {
        fileState.normalizedBuffer = normalizeToLUFS(fileState.originalBuffer, target);
      }
      fileState.normalizedTargetLufs = target;
      return fileState.normalizedBuffer;
    } catch (err) {
      console.warn('[Level Match] Normalization failed, using original buffer:', err);
      return fileState.originalBuffer;
    } finally {
      normalizingPromise = null;
    }
  })();

  return normalizingPromise;
}

// ============================================================================
// Audio Playback & Seeking
// ============================================================================

function getActivePlaybackBuffer() {
  if (playerState.isBypassed) {
    if (levelMatchBtn?.checked && fileState.normalizedBuffer) {
      return fileState.normalizedBuffer;
    }
    return fileState.originalBuffer;
  }
  return fileState.cachedRenderBuffer || fileState.originalBuffer;
}

function startMeterAnimation() {
  startMeter(audioNodes.analyserL, audioNodes.analyserR, () => playerState.isPlaying);
}

function stopMeterAnimation() {
  stopMeter();
}

function startSeekTimer(playbackBuffer) {
  clearInterval(playerState.seekUpdateInterval);
  playerState.seekUpdateInterval = setInterval(() => {
    if (playerState.isPlaying && playbackBuffer && !playerState.isSeeking) {
      const currentTime = audioNodes.context.currentTime - playerState.startTime;
      if (currentTime >= playbackBuffer.duration) {
        stopAudio();
        stopMeterAnimation();
        playerState.pauseTime = 0;
        seekBar.value = 0;
        currentTimeEl.textContent = '0:00';
      } else {
        seekBar.value = currentTime;
        currentTimeEl.textContent = formatTime(currentTime);
        updateWaveSurferProgress(currentTime, playbackBuffer.duration);
      }
    }
  }, 100);
}

function playAudio() {
  if (!audioNodes.context) return;

  const playbackBuffer = getActivePlaybackBuffer();
  if (!playbackBuffer) return;

  try {
    if (audioNodes.context.state === 'suspended') {
      audioNodes.context.resume();
    }

    stopAudio();

    audioNodes.source = audioNodes.context.createBufferSource();
    audioNodes.source.buffer = playbackBuffer;
    connectSourceToOutput(audioNodes.source);

    audioNodes.source.onended = () => {
      if (playerState.isPlaying) {
        playerState.isPlaying = false;
        updatePlayPauseIcon(false);
        clearInterval(playerState.seekUpdateInterval);
        stopMeterAnimation();
      }
    };

    const offset = Math.max(0, Math.min(playerState.pauseTime, playbackBuffer.duration - 0.001));
    playerState.startTime = audioNodes.context.currentTime - offset;
    audioNodes.source.start(0, offset);
    playerState.isPlaying = true;
    updatePlayPauseIcon(true);
    startMeterAnimation();
    startSeekTimer(playbackBuffer);
  } catch (err) {
    console.error('[Playback] Error in playAudio:', err);
    showToast(`Playback error: ${err.message}`, 'error');
    stopAudio();
  }
}

function pauseAudio() {
  if (!playerState.isPlaying) return;
  playerState.pauseTime = audioNodes.context.currentTime - playerState.startTime;
  stopAudio();
  stopMeterAnimation();
}

function stopAudio() {
  if (audioNodes.source) {
    // Clear onended before stopping so a late event can't clobber restarted playback
    const oldSource = audioNodes.source;
    audioNodes.source = null;
    try { oldSource.onended = null; } catch (e) { /* ignore */ }
    try { oldSource.stop(); } catch (e) { /* ignore */ }
    try { oldSource.disconnect(); } catch (e) { /* ignore */ }
  }
  playerState.isPlaying = false;
  updatePlayPauseIcon(false);
  clearInterval(playerState.seekUpdateInterval);
}

function stopAndResetPlayback() {
  stopAudio();
  stopMeterAnimation();
  playerState.pauseTime = 0;
  seekBar.value = 0;
  currentTimeEl.textContent = '0:00';
  if (audioNodes.buffer?.duration) {
    updateWaveSurferProgress(0, audioNodes.buffer.duration);
  }
}

function seekTo(time) {
  if (playerState.isSeeking) return;
  playerState.isSeeking = true;
  playerState.pauseTime = time;

  if (playerState.isPlaying) {
    playAudio();
  } else {
    currentTimeEl.textContent = formatTime(time);
    updateWaveSurferProgress(time, audioNodes.buffer?.duration);
  }

  if (playerState.seekTimeout) clearTimeout(playerState.seekTimeout);
  playerState.seekTimeout = setTimeout(() => {
    playerState.isSeeking = false;
    playerState.seekTimeout = null;
  }, 50);
}

// ============================================================================
// Audio File Loading
// ============================================================================

async function loadAudioFile(file) {
  const ctx = initAudioContext();
  showLoadingModal('Loading audio...', 10);

  try {
    const arrayBuffer = await file.arrayBuffer();
    const originalBlob = new Blob([arrayBuffer], { type: file.type || 'audio/mpeg' });

    showLoadingModal('Decoding audio...', 35);
    let decodedBuffer;
    try {
      decodedBuffer = await ctx.decodeAudioData(arrayBuffer);
    } catch (decodeError) {
      throw new Error('Cannot decode audio file. Format may be unsupported or file is corrupted.');
    }

    // Detect and remove DC offset
    showLoadingModal('Checking DC offset...', 55);
    const dcInfo = detectDCOffsetBuffer(decodedBuffer);
    const dcSeverity = getDCOffsetSeverity(dcInfo.average.percent);

    if (dcInfo.significant) {
      for (let ch = 0; ch < decodedBuffer.numberOfChannels; ch++) {
        removeDCOffset(decodedBuffer.getChannelData(ch));
      }
      fileState.dcOffset = { percent: dcInfo.average.percent, severity: dcSeverity, removed: true };
    } else {
      fileState.dcOffset = { percent: dcInfo.average.percent, severity: dcSeverity, removed: false };
    }

    fileState.originalBuffer = decodedBuffer;
    fileState.normalizedBuffer = null;
    fileState.normalizedTargetLufs = null;
    fileState.cachedRenderBuffer = null;
    fileState.cachedRenderLufs = null;
    fileState.cachedRenderSettingsKey = null;
    fileState.cacheRenderVersion++;
    audioNodes.buffer = decodedBuffer;

    showLoadingModal('Analyzing levels...', 75);
    await new Promise(resolve => setTimeout(resolve, 10));

    fileState.originalLufs = measureLUFS(decodedBuffer);
    fileState.originalTruePeak = findTruePeak(decodedBuffer);
    fileState.originalSampleRate = decodedBuffer.sampleRate;

    createAudioChain();

    // Update duration display
    const duration = decodedBuffer.duration;
    durationEl.textContent = formatTime(duration);
    seekBar.max = duration;

    // Initialize waveform with original file blob (auto-updates once cache render completes)
    initWaveSurfer(decodedBuffer, originalBlob, {
      onSeek: (time) => {
        seekBar.value = time;
        currentTimeEl.textContent = formatTime(time);
        seekTo(time);
      },
      getBuffer: () => getActivePlaybackBuffer() || audioNodes.buffer
    });

    // Enable export right away; Play unlocks as soon as the first master preview finishes
    playBtn.disabled = true;
    stopBtn.disabled = true;
    processBtn.disabled = false;
    document.body.classList.add('audio-loaded');

    // Kick off a single background master render (and lazy level-match only if checked)
    scheduleRenderToCache();
    if (levelMatchBtn?.checked) {
      ensureNormalizedBuffer();
    }

    hideLoadingModal();
    return true;
  } catch (error) {
    console.error('Error loading audio:', error);
    hideLoadingModal();
    showToast(`Error: ${error.message}`, 'error');
    return false;
  }
}

async function loadFile(file) {
  if (isProcessing) {
    showToast('Cannot load file while processing', 'error');
    return false;
  }

  try {
    await cleanupAudioContext();

    currentFile = file;
    fileState.selectedFilePath = file.name;

    const loaded = await loadAudioFile(file);
    if (loaded && fileState.originalBuffer) {
      const name = file.name.substring(0, 100);
      const ext = name.split('.').pop().toUpperCase();
      const sampleRateKHz = (fileState.originalSampleRate / 1000).toFixed(1);
      const duration = formatTime(fileState.originalBuffer.duration);
      const lufs = Number.isFinite(fileState.originalLufs) ? fileState.originalLufs.toFixed(1) : '--';
      const truePeak = Number.isFinite(fileState.originalTruePeak) ? fileState.originalTruePeak.toFixed(1) : '--';
      const estimatedBitrate = Math.round((file.size * 8) / (fileState.originalBuffer.duration * 1000));

      fileName.textContent = name;
      fileMeta.textContent = `${ext} • ${estimatedBitrate}kbps • ${sampleRateKHz}kHz • ${lufs} LUFS • ${truePeak} dBTP • ${duration}`;

      if (dcOffsetBadge) {
        if (fileState.dcOffset?.removed) {
          dcOffsetBadge.classList.remove('hidden');
          dcOffsetBadge.title = `DC offset of ${fileState.dcOffset.percent.toFixed(3)}% was detected and removed`;
        } else {
          dcOffsetBadge.classList.add('hidden');
        }
      }

      fileZoneContent.classList.add('hidden');
      fileLoaded.classList.remove('hidden');
      updateChecklist();
      return true;
    }
    return false;
  } catch (error) {
    console.error('Error in loadFile:', error);
    showToast(`Failed to load file: ${error.message}`, 'error');
    return false;
  }
}

// File selection & Drag-and-drop
selectFileBtn.addEventListener('click', () => fileInput.click());

changeFileBtn.addEventListener('click', () => {
  stopAudio();
  stopMeterAnimation();
  playerState.pauseTime = 0;
  fileInput.click();
});

fileInput.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (file) await loadFile(file);
  fileInput.value = '';
});

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('drag-over');
});

dropZone.addEventListener('dragleave', () => {
  dropZone.classList.remove('drag-over');
});

dropZone.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file && /\.(mp3|wav|flac|aac|m4a|mp4)$/i.test(file.name)) {
    stopAudio();
    stopMeterAnimation();
    playerState.pauseTime = 0;
    await loadFile(file);
  }
});

// ============================================================================
// Transport Controls & Keyboard Shortcuts
// ============================================================================

playBtn.addEventListener('click', () => {
  if (playerState.isPlaying) {
    pauseAudio();
  } else {
    playAudio();
  }
});

stopBtn.addEventListener('click', stopAndResetPlayback);

seekBar.addEventListener('input', () => {
  currentTimeEl.textContent = formatTime(parseFloat(seekBar.value));
});

bypassBtn.addEventListener('click', async () => {
  playerState.isBypassed = !playerState.isBypassed;
  const bypassLabel = bypassBtn.querySelector('.bypass-label');
  if (bypassLabel) {
    bypassLabel.textContent = playerState.isBypassed ? 'OFF' : 'FX';
  }
  bypassBtn.classList.toggle('active', playerState.isBypassed);

  if (playerState.isBypassed) {
    if (levelMatchBtn?.checked && !fileState.normalizedBuffer) {
      await ensureNormalizedBuffer();
    }
    showOriginalWaveform();
  } else if (fileState.cachedRenderBuffer) {
    updateWaveformBuffer(fileState.cachedRenderBuffer);
  }

  if (playerState.isPlaying) {
    playerState.pauseTime = audioNodes.context.currentTime - playerState.startTime;
    playAudio();
  }
});

levelMatchBtn.addEventListener('change', async () => {
  if (levelMatchBtn.checked && fileState.originalBuffer) {
    await ensureNormalizedBuffer();
  }
  if (playerState.isBypassed && playerState.isPlaying) {
    playerState.pauseTime = audioNodes.context.currentTime - playerState.startTime;
    playAudio();
  }
});

// Keyboard shortcuts: Space (Play/Pause), S (Stop), B (FX Bypass A/B)
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (!fileState.originalBuffer || isProcessing) return;

  const target = e.target;
  const tag = target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
    return;
  }

  if (e.code === 'Space') {
    // Let focused buttons handle Space natively without double-firing
    if (tag === 'BUTTON') return;
    if (playBtn.disabled) return;
    e.preventDefault();
    if (playerState.isPlaying) {
      pauseAudio();
    } else {
      playAudio();
    }
  } else if (e.code === 'KeyS') {
    if (stopBtn.disabled) return;
    e.preventDefault();
    stopAndResetPlayback();
  } else if (e.code === 'KeyB') {
    e.preventDefault();
    bypassBtn.click();
  }
});

// ============================================================================
// Export / WAV Download (Reuses Fresh Cached Master When Available)
// ============================================================================

async function cancelProcessing() {
  if (!isProcessing || processingCancelled) return;
  processingCancelled = true;
  modalCancelBtn.disabled = true;
  showLoadingModal('Cancelling...', 0, false);

  if (processingPromise) {
    try {
      await processingPromise;
    } catch (e) {
      // Expected on cancel
    }
  }
}

modalCancelBtn.addEventListener('click', cancelProcessing);

processBtn.addEventListener('click', async () => {
  if (!fileState.originalBuffer) {
    showToast('✗ No audio loaded', 'error');
    return;
  }

  isProcessing = true;
  processingCancelled = false;
  processBtn.disabled = true;
  modalCancelBtn.disabled = false;

  processingPromise = processAudio();
  await processingPromise;
  processingPromise = null;
});

async function processAudio() {
  const parsedSampleRate = parseInt(sampleRate.value, 10) || 44100;
  const parsedBitDepth = parseInt(bitDepth.value, 10) || 16;
  const rawStereoWidth = parseInt(stereoWidthSlider.value, 10);
  const parsedStereoWidth = Number.isFinite(rawStereoWidth) ? rawStereoWidth : 100;

  if (![44100, 48000].includes(parsedSampleRate)) {
    showToast('Invalid sample rate', 'error');
    processBtn.disabled = false;
    isProcessing = false;
    return;
  }
  if (![16, 24].includes(parsedBitDepth)) {
    showToast('Invalid bit depth', 'error');
    processBtn.disabled = false;
    isProcessing = false;
    return;
  }
  if (parsedStereoWidth < 0 || parsedStereoWidth > 200) {
    showToast('Invalid stereo width', 'error');
    processBtn.disabled = false;
    isProcessing = false;
    return;
  }

  const settings = getExportSettings();
  settings.sampleRate = parsedSampleRate;
  settings.bitDepth = parsedBitDepth;
  settings.stereoWidth = parsedStereoWidth;

  const updateProgress = (percent, text) => {
    showLoadingModal(text || 'Rendering...', percent, true);
  };

  try {
    showLoadingModal('Preparing audio...', 2, true);
    if (processingCancelled) throw new Error('Cancelled');
    if (!fileState.originalBuffer) throw new Error('Audio buffer was unloaded during processing');

    const exportDspKey = getDspSettingsKey(settings);
    const canReuseCache = Boolean(
      fileState.cachedRenderBuffer &&
      !fileState.isRenderingCache &&
      !cacheRenderTimeout &&
      fileState.cachedRenderSettingsKey === exportDspKey
    );

    let outputData;
    let masteredBuffer = null;

    if (canReuseCache) {
      // Cache is already an exact export-parity full-chain render — skip re-running DSP!
      masteredBuffer = fileState.cachedRenderBuffer;
      updateProgress(50, 'Using mastered buffer...');
    } else {
      showLoadingModal('Rendering audio...', 5, true);
      const dspWorker = getDSPWorker();

      if (dspWorker && dspWorker.isReady) {
        try {
          const result = await dspWorker.renderFullChain(
            fileState.originalBuffer,
            settings,
            'export',
            (progress, status) => updateProgress(Math.round(5 + progress * 75), status)
          );
          if (processingCancelled) throw new Error('Cancelled');
          masteredBuffer = result.audioBuffer;
        } catch (workerErr) {
          if (processingCancelled || workerErr?.message === 'Cancelled') throw workerErr;
          console.warn('[Export] Worker render failed, falling back to main thread:', workerErr);
          outputData = await renderOffline(fileState.originalBuffer, settings, updateProgress, {
            shouldCancel: () => processingCancelled
          });
        }
      } else {
        outputData = await renderOffline(fileState.originalBuffer, settings, updateProgress, {
          shouldCancel: () => processingCancelled
        });
      }
    }

    if (!outputData && masteredBuffer) {
      let exportBuffer = masteredBuffer;
      const needsResample = exportBuffer.sampleRate !== parsedSampleRate;

      if (needsResample) {
        updateProgress(canReuseCache ? 60 : 82, `Resampling to ${parsedSampleRate / 1000}kHz...`);
        exportBuffer = await resampleAudioBuffer(exportBuffer, parsedSampleRate);
      }
      if (processingCancelled) throw new Error('Cancelled');

      const encodeStart = canReuseCache ? (needsResample ? 70 : 55) : 85;
      const encodeSpan = 95 - encodeStart;
      updateProgress(encodeStart, 'Encoding WAV...');
      await new Promise(resolve => setTimeout(resolve, 0));

      outputData = await encodeWAVAsync(exportBuffer, parsedSampleRate, parsedBitDepth, {
        onProgress: (p) => updateProgress(Math.round(encodeStart + p * encodeSpan), 'Encoding WAV...'),
        shouldCancel: () => processingCancelled,
        ditherMode: settings.ditherMode
      });
    }

    if (processingCancelled) throw new Error('Cancelled');

    showLoadingModal('Preparing download...', 96, true);
    const blob = new Blob([outputData], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);

    const inputName = currentFile?.name || 'audio';
    const baseName = inputName.replace(/\.[^.]+$/, '');
    const outputName = `${baseName}_mastered.wav`;

    const a = document.createElement('a');
    a.href = url;
    a.download = outputName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    showLoadingModal('Complete!', 100, false);
    setTimeout(() => {
      hideLoadingModal();
      showToast('✓ Export complete! Your mastered file is downloading.', 'success');
    }, 300);
  } catch (error) {
    hideLoadingModal();
    if (processingCancelled || error.message === 'Cancelled') {
      showToast('Export cancelled.');
    } else {
      console.error('Processing error:', error);
      showToast(`✗ Error: ${error.message || error}`, 'error');
    }
  }

  isProcessing = false;
  processBtn.disabled = false;
}

// ============================================================================
// Settings Event Listeners
// ============================================================================

[
  normalizeLoudness,
  truePeakLimit,
  cleanLowEnd,
  glueCompression,
  centerBass,
  cutMud,
  deharsh,
  addAir,
  tapeWarmth,
  addPunch
].forEach(el => {
  el.addEventListener('change', () => {
    scheduleRenderToCache();
    updateChecklist();
  });
});

stereoWidthSlider.addEventListener('input', () => {
  stereoWidthValue.textContent = `${stereoWidthSlider.value}%`;
});

stereoWidthSlider.addEventListener('change', () => {
  scheduleRenderToCache();
});

targetLufsSlider.addEventListener('input', () => {
  const newValue = parseFloat(targetLufsSlider.value);
  setTargetLufs(newValue);
  targetLufsValue.textContent = `${newValue} LUFS`;

  // Invalidate cached level-match buffer; rebuild lazily only if Lvl Match is ON
  fileState.normalizedBuffer = null;
  fileState.normalizedTargetLufs = null;

  if (normalizeLoudness.checked) {
    scheduleRenderToCache();
  }
  if (levelMatchBtn?.checked && fileState.originalBuffer) {
    ensureNormalizedBuffer();
  }
});

[sampleRate, bitDepth].forEach(el => {
  el.addEventListener('change', () => {
    updateDitherControlState();
    updateOutputPresetButtons(outputPresets);
  });
});

// ============================================================================
// Tooltip System
// ============================================================================

const tooltip = document.getElementById('tooltip');
const showTipsCheckbox = document.getElementById('showTips');
let tooltipTimeout = null;

const savedTipsPref = localStorage.getItem('showTips');
if (savedTipsPref !== null) {
  showTipsCheckbox.checked = savedTipsPref === 'true';
}

showTipsCheckbox.addEventListener('change', () => {
  localStorage.setItem('showTips', showTipsCheckbox.checked);
  if (!showTipsCheckbox.checked) {
    tooltip.classList.remove('visible');
  }
});

document.querySelectorAll('[data-tip]').forEach(el => {
  el.addEventListener('mouseenter', () => {
    if (!showTipsCheckbox.checked) return;
    const tipText = el.getAttribute('data-tip');
    if (!tipText) return;

    clearTimeout(tooltipTimeout);
    tooltipTimeout = setTimeout(() => {
      tooltip.textContent = tipText;
      const rect = el.getBoundingClientRect();
      let left = rect.left;
      let top = rect.bottom + 8;

      tooltip.style.left = '0px';
      tooltip.style.top = '0px';
      tooltip.classList.add('visible');

      const tooltipRect = tooltip.getBoundingClientRect();
      if (left + tooltipRect.width > window.innerWidth - 20) {
        left = window.innerWidth - tooltipRect.width - 20;
      }
      if (top + tooltipRect.height > window.innerHeight - 20) {
        top = rect.top - tooltipRect.height - 8;
      }

      tooltip.style.left = `${Math.max(10, left)}px`;
      tooltip.style.top = `${top}px`;
    }, 400);
  });

  el.addEventListener('mouseleave', () => {
    clearTimeout(tooltipTimeout);
    tooltip.classList.remove('visible');
  });
});

// ============================================================================
// Window Cleanup
// ============================================================================

window.addEventListener('beforeunload', () => {
  if (meterState.animationId) {
    cancelAnimationFrame(meterState.animationId);
    meterState.animationId = null;
  }
  if (playerState.seekUpdateInterval) {
    clearInterval(playerState.seekUpdateInterval);
    playerState.seekUpdateInterval = null;
  }
  if (audioNodes.source) {
    try { audioNodes.source.stop(); } catch (e) { /* ignore */ }
  }
  destroyWaveSurfer();

  Object.keys(faders).forEach(key => {
    if (faders[key] && typeof faders[key].destroy === 'function') {
      try { faders[key].destroy(); } catch (e) { /* ignore */ }
    }
    faders[key] = null;
  });

  if (audioNodes.context && audioNodes.context.state !== 'closed') {
    try { audioNodes.context.close(); } catch (e) { /* ignore */ }
  }
});

// ============================================================================
// Initialize
// ============================================================================

initFaders({
  onInputGainChangeEnd: () => scheduleRenderToCache(),
  onCeilingChangeEnd: () => scheduleRenderToCache(),
  onEQChangeEnd: () => scheduleRenderToCache()
});

setupEQPresets(eqPresets, () => scheduleRenderToCache());

setupOutputPresets(outputPresets, () => {
  updateDitherControlState();
  updateOutputPresetButtons(outputPresets);
});
updateDitherControlState();
updateOutputPresetButtons(outputPresets);
updateChecklist();
initBatchMastering();

initDSPWorker().then(() => {
  console.log('[App] DSP Worker initialized');
}).catch(err => {
  console.warn('[App] DSP Worker initialization failed, falling back to main thread:', err);
});
