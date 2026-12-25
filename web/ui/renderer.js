/**
 * Renderer Module
 * Offline audio rendering for export and main-thread cache fallback.
 * Uses the exact same canonical DSP chain (processMasteringChain) as dsp-worker.js
 * so preview, metering, and export always match identically.
 */

import { processMasteringChain } from '../lib/dsp/index.js';
import { encodeWAVAsync } from './encoder.js';

/**
 * Resample an AudioBuffer to a target sample rate.
 * Uses OfflineAudioContext so output sample data and WAV header stay aligned.
 * @param {AudioBuffer} sourceBuffer - Source audio buffer
 * @param {number} targetSampleRate - Target sample rate in Hz
 * @returns {Promise<AudioBuffer>} Resampled buffer (or original if unchanged)
 */
export async function resampleAudioBuffer(sourceBuffer, targetSampleRate) {
  if (!sourceBuffer || !targetSampleRate || sourceBuffer.sampleRate === targetSampleRate) {
    return sourceBuffer;
  }

  const numChannels = sourceBuffer.numberOfChannels;
  const numSamples = Math.ceil(sourceBuffer.duration * targetSampleRate);
  const offlineCtx = new OfflineAudioContext(numChannels, numSamples, targetSampleRate);
  const source = offlineCtx.createBufferSource();

  source.buffer = sourceBuffer;
  source.connect(offlineCtx.destination);
  source.start(0);

  return offlineCtx.startRendering();
}

/**
 * Render audio buffer through the canonical DSP chain on the main thread (fallback for export)
 * @param {AudioBuffer} sourceBuffer - Source audio buffer
 * @param {Object} settings - Processing settings
 * @param {Function} onProgress - Progress callback (0-100, statusText)
 * @param {Object} options - Additional render options
 * @param {Function} options.shouldCancel - Optional cancellation predicate
 * @returns {Promise<Uint8Array>} WAV file data
 */
export async function renderOffline(sourceBuffer, settings, onProgress, options = {}) {
  const { shouldCancel = null } = options || {};
  const throwIfCancelled = () => {
    if (shouldCancel && shouldCancel()) {
      throw new Error('Cancelled');
    }
  };

  const targetSampleRate = settings.sampleRate || sourceBuffer.sampleRate || 48000;

  console.log('[Offline Render] Starting canonical chain fallback...', {
    duration: sourceBuffer.duration,
    sourceSampleRate: sourceBuffer.sampleRate,
    targetSampleRate
  });

  if (onProgress) onProgress(5, 'Rendering audio...');
  // Yield once so modal paints before synchronous main-thread DSP fallback
  await new Promise(resolve => setTimeout(resolve, 0));
  throwIfCancelled();

  const { buffer: masteredBuffer } = processMasteringChain(sourceBuffer, settings, {
    mode: 'export',
    shouldCancel,
    onProgress: (p, status) => {
      if (onProgress) onProgress(Math.round(5 + p * 75), status);
    }
  });
  throwIfCancelled();

  let exportBuffer = masteredBuffer;
  const needsResample = exportBuffer.sampleRate !== targetSampleRate;
  if (needsResample) {
    if (onProgress) onProgress(82, `Resampling to ${targetSampleRate / 1000}kHz...`);
    await new Promise(resolve => setTimeout(resolve, 0));
    exportBuffer = await resampleAudioBuffer(exportBuffer, targetSampleRate);
    throwIfCancelled();
  }

  if (onProgress) onProgress(85, 'Encoding WAV...');
  await new Promise(resolve => setTimeout(resolve, 0));

  const wavData = await encodeWAVAsync(exportBuffer, targetSampleRate, settings.bitDepth || 24, {
    onProgress: (p) => {
      if (onProgress) onProgress(Math.round(85 + p * 10), 'Encoding WAV...');
    },
    ditherMode: settings.ditherMode,
    shouldCancel
  });

  console.log('[Offline Render] Complete!', { outputSize: wavData.byteLength });
  return wavData;
}

/**
 * Render to AudioBuffer on the main thread (fallback for preview cache)
 * @param {AudioBuffer} sourceBuffer - Source audio buffer
 * @param {Object} settings - Processing settings
 * @param {'preview'|'export'} mode - 'preview' (heavy FX only) or 'export' (full chain)
 * @returns {Promise<{buffer: AudioBuffer, lufs: number}>}
 */
export async function renderToAudioBuffer(sourceBuffer, settings, mode = 'export') {
  console.log(`[Cache Render] Main-thread fallback (${mode})...`, {
    duration: sourceBuffer.duration,
    sampleRate: sourceBuffer.sampleRate
  });

  const { buffer, lufs } = processMasteringChain(sourceBuffer, settings, { mode });
  console.log('[Cache Render] Final LUFS:', lufs.toFixed(1));
  return { buffer, lufs };
}
