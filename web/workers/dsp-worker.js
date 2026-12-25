/**
 * DSP Web Worker
 * Handles heavy audio processing off the main thread using the canonical
 * DSP modules in ../lib/dsp/ so worker and main-thread fallback stay identical.
 *
 * Message format:
 * - Request: { type: string, id: number, data: object }
 * - Response: { id: number, success: boolean, result?: any, error?: string }
 * - Progress: { id: number, type: 'PROGRESS', progress: number, status: string }
 */

import {
  LIMITER_DEFAULTS,
  measureLUFS,
  findTruePeak,
  normalizeToLUFS,
  applyLookaheadLimiter,
  processMasteringChain
} from '../lib/dsp/index.js';

/**
 * Worker-compatible AudioBuffer replacement backed by Float32Arrays.
 */
class WorkerAudioBuffer {
  constructor({ numberOfChannels, length, sampleRate }) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this._channels = [];
    for (let i = 0; i < numberOfChannels; i++) {
      this._channels.push(new Float32Array(length));
    }
  }

  getChannelData(channel) {
    return this._channels[channel];
  }

  copyToChannel(source, channel, startInChannel = 0) {
    this._channels[channel].set(source, startInChannel);
  }

  copyFromChannel(dest, channel, startInChannel = 0) {
    dest.set(this._channels[channel].subarray(startInChannel, startInChannel + dest.length));
  }
}

// Polyfill AudioBuffer for worker context so all shared DSP modules run natively
globalThis.AudioBuffer = WorkerAudioBuffer;

function sendProgress(id, progress, status) {
  self.postMessage({ id, type: 'PROGRESS', progress, status });
}

function bufferFromChannels(channels, sampleRate) {
  const buf = new WorkerAudioBuffer({
    numberOfChannels: channels.length,
    length: channels[0].length,
    sampleRate
  });
  for (let ch = 0; ch < channels.length; ch++) {
    buf.copyToChannel(channels[ch], ch);
  }
  return buf;
}

function extractTransferableChannels(buffer) {
  const channels = [];
  const transferables = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const copy = buffer.getChannelData(ch).slice();
    channels.push(copy);
    transferables.push(copy.buffer);
  }
  return { channels, transferables };
}

self.onmessage = async (e) => {
  const { type, id, data } = e.data;

  try {
    switch (type) {
      case 'MEASURE_LUFS': {
        const buffer = bufferFromChannels(data.channels, data.sampleRate);
        const lufs = measureLUFS(buffer);
        sendProgress(id, 1.0, 'Complete');
        self.postMessage({ id, success: true, result: { lufs } });
        return;
      }

      case 'FIND_TRUE_PEAK': {
        const buffer = bufferFromChannels(data.channels, data.sampleRate);
        const peakDB = findTruePeak(buffer);
        sendProgress(id, 1.0, 'Complete');
        self.postMessage({ id, success: true, result: { peakDB } });
        return;
      }

      case 'NORMALIZE': {
        const targetLUFS = data.targetLUFS ?? -14;
        const ceilingDB = data.ceilingDB ?? -1;
        const inputBuffer = bufferFromChannels(data.channels, data.sampleRate);

        sendProgress(id, 0.1, 'Measuring loudness...');
        const currentLUFS = measureLUFS(inputBuffer, targetLUFS);
        const currentPeakDB = findTruePeak(inputBuffer);

        sendProgress(id, 0.4, 'Normalizing loudness...');
        const normalizedBuffer = normalizeToLUFS(inputBuffer, targetLUFS, ceilingDB);

        sendProgress(id, 0.9, 'Verifying levels...');
        const finalLUFS = measureLUFS(normalizedBuffer, targetLUFS);
        const finalPeakDB = findTruePeak(normalizedBuffer);
        const gainApplied = Number.isFinite(currentLUFS) ? targetLUFS - currentLUFS : 0;
        const limiterApplied = Number.isFinite(currentPeakDB) && (currentPeakDB + gainApplied > ceilingDB);

        const { channels, transferables } = extractTransferableChannels(normalizedBuffer);
        sendProgress(id, 1.0, 'Complete');
        self.postMessage({
          id,
          success: true,
          result: {
            channels,
            currentLUFS,
            finalLUFS,
            peakDB: finalPeakDB,
            gainApplied,
            limiterApplied
          }
        }, transferables);
        return;
      }

      case 'APPLY_LIMITER': {
        const inputBuffer = bufferFromChannels(data.channels, data.sampleRate);
        sendProgress(id, 0.2, 'Applying limiter...');
        const limitedBuffer = applyLookaheadLimiter(
          inputBuffer,
          data.ceilingLinear || LIMITER_DEFAULTS.CEILING_LINEAR,
          data.lookaheadMs || LIMITER_DEFAULTS.LOOKAHEAD_MS,
          data.releaseMs || LIMITER_DEFAULTS.RELEASE_MS,
          data.kneeDB ?? LIMITER_DEFAULTS.KNEE_DB,
          data.preserveTransients !== false
        );
        const { channels, transferables } = extractTransferableChannels(limitedBuffer);
        sendProgress(id, 1.0, 'Complete');
        self.postMessage({ id, success: true, result: { channels } }, transferables);
        return;
      }

      case 'RENDER_FULL_CHAIN': {
        const { channels: inChannels, sampleRate, settings, mode = 'export' } = data;
        const inputBuffer = bufferFromChannels(inChannels, sampleRate);

        const { buffer, lufs, measuredLufs } = processMasteringChain(inputBuffer, settings, {
          mode,
          onProgress: (progress, status) => sendProgress(id, progress, status)
        });

        const { channels, transferables } = extractTransferableChannels(buffer);
        self.postMessage({
          id,
          success: true,
          result: { channels, lufs, measuredLufs }
        }, transferables);
        return;
      }

      default:
        throw new Error(`Unknown message type: ${type}`);
    }
  } catch (error) {
    console.error('[Worker] Error:', error);
    self.postMessage({ id, success: false, error: error.message });
  }
};

console.log('[DSP Worker] Initialized');
