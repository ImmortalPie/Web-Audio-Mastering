/**
 * Canonical Mastering Signal Chain
 * Single source of truth used by both the Web Worker and main-thread fallback
 * so preview, metering, and export stay bit-exact in parity.
 */

import { LIMITER_DEFAULTS } from './constants.js';
import {
  applyBiquadFilter,
  calcLowShelfCoeffs,
  calcHighShelfEQCoeffs,
  calcPeakingCoeffs
} from './utils.js';
import { measureLUFS } from './lufs.js';
import { normalizeToLUFS } from './normalizer.js';
import { processHybridDynamic } from './dynamic-processor.js';
import { applyExciter } from './exciter.js';
import { applyTapeWarmth } from './multiband-saturation.js';
import { applyMultibandTransient } from './multiband-transient.js';
import { applyFinalFilters } from './final-filters.js';
import { adjustStereoWidth } from './stereo.js';
import { applyMasteringSoftClip } from './soft-clipper.js';
import { applyLookaheadLimiter } from './limiter.js';

/**
 * Clone an AudioBuffer (or WorkerAudioBuffer) so inputs are never mutated.
 * @param {AudioBuffer} buffer
 * @returns {AudioBuffer}
 */
function cloneBuffer(buffer) {
  const out = new AudioBuffer({
    numberOfChannels: buffer.numberOfChannels,
    length: buffer.length,
    sampleRate: buffer.sampleRate
  });
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    out.copyToChannel(buffer.getChannelData(ch), ch);
  }
  return out;
}

/**
 * Apply a single biquad filter across all channels of an AudioBuffer.
 * @param {AudioBuffer} buffer
 * @param {Object} coeffs - { b0, b1, b2, a1, a2 }
 * @returns {AudioBuffer}
 */
function filterBuffer(buffer, coeffs) {
  const numChannels = buffer.numberOfChannels;
  const out = new AudioBuffer({
    numberOfChannels: numChannels,
    length: buffer.length,
    sampleRate: buffer.sampleRate
  });
  for (let ch = 0; ch < numChannels; ch++) {
    const filtered = applyBiquadFilter(buffer.getChannelData(ch), coeffs);
    out.copyToChannel(filtered, ch);
  }
  return out;
}

/**
 * Apply 5-Band Parametric EQ + Cut Mud (250Hz, -3dB, Q=1.5)
 * Uses RBJ biquad coefficients matching Web Audio BiquadFilterNode.
 * @param {AudioBuffer} buffer
 * @param {Object} settings
 * @returns {AudioBuffer}
 */
export function applyParametricEQ(buffer, settings = {}) {
  const sampleRate = buffer.sampleRate;
  const eqValues = settings.eqValues || {
    low: Number(settings.eqLow) || 0,
    lowMid: Number(settings.eqLowMid) || 0,
    mid: Number(settings.eqMid) || 0,
    highMid: Number(settings.eqHighMid) || 0,
    high: Number(settings.eqHigh) || 0
  };

  let outBuffer = buffer;

  // 1. Low Shelf (80Hz)
  if (eqValues.low !== 0) {
    outBuffer = filterBuffer(outBuffer, calcLowShelfCoeffs(sampleRate, 80, eqValues.low, 1.0));
  }

  // 2. Low Mid (250Hz, Q=1.0)
  if (eqValues.lowMid !== 0) {
    outBuffer = filterBuffer(outBuffer, calcPeakingCoeffs(sampleRate, 250, eqValues.lowMid, 1.0));
  }

  // 3. Mid (1kHz, Q=1.0)
  if (eqValues.mid !== 0) {
    outBuffer = filterBuffer(outBuffer, calcPeakingCoeffs(sampleRate, 1000, eqValues.mid, 1.0));
  }

  // 4. High Mid (4kHz, Q=1.0)
  if (eqValues.highMid !== 0) {
    outBuffer = filterBuffer(outBuffer, calcPeakingCoeffs(sampleRate, 4000, eqValues.highMid, 1.0));
  }

  // 5. High Shelf (12kHz)
  if (eqValues.high !== 0) {
    outBuffer = filterBuffer(outBuffer, calcHighShelfEQCoeffs(sampleRate, 12000, eqValues.high, 1.0));
  }

  // 6. Cut Mud (250Hz, -3dB, Q=1.5)
  if (settings.cutMud) {
    outBuffer = filterBuffer(outBuffer, calcPeakingCoeffs(sampleRate, 250, -3.0, 1.5));
  }

  return outBuffer;
}

/**
 * Apply Glue Compressor (stereo-linked peak detector + soft knee)
 * @param {AudioBuffer} buffer
 * @param {Object} options
 * @returns {AudioBuffer}
 */
export function applyGlueCompressor(buffer, options = {}) {
  const {
    threshold = -18,
    ratio = 3,
    attack = 0.02,
    release = 0.25,
    knee = 10
  } = options;

  const sampleRate = buffer.sampleRate;
  const numChannels = buffer.numberOfChannels;
  const length = buffer.length;

  const channels = [];
  for (let c = 0; c < numChannels; c++) {
    channels.push(buffer.getChannelData(c));
  }

  const attackCoef = Math.exp(-1 / Math.max(1, attack * sampleRate));
  const releaseCoef = Math.exp(-1 / Math.max(1, release * sampleRate));
  const halfKnee = Math.max(0, knee) * 0.5;
  const kneeStart = threshold - halfKnee;
  const kneeEnd = threshold + halfKnee;
  const invSlope = 1 - 1 / Math.max(1, ratio);

  let envelope = 0;
  const gainCurve = new Float32Array(length);

  for (let i = 0; i < length; i++) {
    // Stereo-linked peak sidechain (preserves wide/out-of-phase stereo energy)
    let inputAbs = 0;
    for (let c = 0; c < numChannels; c++) {
      const a = Math.abs(channels[c][i]);
      if (a > inputAbs) inputAbs = a;
    }

    if (inputAbs > envelope) {
      envelope = attackCoef * envelope + (1 - attackCoef) * inputAbs;
    } else {
      envelope = releaseCoef * envelope + (1 - releaseCoef) * inputAbs;
    }

    let gain = 1.0;
    if (envelope > 1e-8) {
      const envDb = 20 * Math.log10(envelope);
      let reductionDb = 0;

      if (halfKnee > 0 && envDb > kneeStart && envDb < kneeEnd) {
        // Quadratic soft knee transition
        const x = envDb - kneeStart;
        reductionDb = (invSlope * x * x) / (2 * knee);
      } else if (envDb >= kneeEnd) {
        reductionDb = (envDb - threshold) * invSlope;
      }

      if (reductionDb > 0) {
        gain = Math.pow(10, -reductionDb / 20);
      }
    }

    gainCurve[i] = gain;
  }

  const outBuffer = new AudioBuffer({
    numberOfChannels: numChannels,
    length,
    sampleRate
  });

  for (let c = 0; c < numChannels; c++) {
    const input = channels[c];
    const output = outBuffer.getChannelData(c);
    for (let i = 0; i < length; i++) {
      output[i] = input[i] * gainCurve[i];
    }
  }

  return outBuffer;
}

/**
 * Run the canonical full mastering DSP chain.
 *
 * Order:
 * 0. Input Gain (pre-FX)
 * 1. De-harsh (Hybrid Dynamic Processor)
 * 2. Add Air (Exciter)
 * 3. Tape Warmth (Multiband Saturation)
 * 4. Add Punch (Multiband Transient Shaper)
 * 5. Final Filters (HPF 30Hz if Clean Low End + LPF 18kHz)
 * 6. 5-Band Parametric EQ + Cut Mud
 * 7. Glue Compressor
 * 8. Stereo Processing (Width + Mono Bass below 200Hz)
 * 9. LUFS Normalization (gain-only)
 * 10. Mastering Soft Clipper
 * 11. Lookahead True Peak Limiter
 *
 * @param {AudioBuffer} inputBuffer
 * @param {Object} settings
 * @param {Object} [options]
 * @param {'preview'|'export'} [options.mode='export']
 * @param {(progress: number, status: string) => void} [options.onProgress]
 * @param {() => boolean} [options.shouldCancel]
 * @returns {{ buffer: AudioBuffer, lufs: number, measuredLufs: number }}
 */
export function processMasteringChain(inputBuffer, settings = {}, options = {}) {
  const {
    mode = 'export',
    onProgress = null,
    shouldCancel = null
  } = options;

  const report = (progress, status) => {
    if (shouldCancel && shouldCancel()) {
      throw new Error('Cancelled');
    }
    if (onProgress) onProgress(progress, status);
  };

  report(0.05, 'Preparing audio buffer...');
  let buffer = cloneBuffer(inputBuffer);

  // 0. Input Gain (pre-FX)
  const inputGainDb = Number(settings.inputGain) || 0;
  if (inputGainDb !== 0) {
    report(0.10, 'Applying input gain...');
    const gainLin = Math.pow(10, inputGainDb / 20);
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const channelData = buffer.getChannelData(ch);
      for (let i = 0; i < channelData.length; i++) {
        channelData[i] *= gainLin;
      }
    }
  }

  // 1. De-harsh (Hybrid Dynamic Processor)
  if (settings.deharsh) {
    report(0.15, 'Applying hybrid dynamic processor...');
    buffer = processHybridDynamic(buffer, 'mastering');
  }

  // 2. Add Air (Exciter)
  if (settings.addAir) {
    report(0.30, 'Applying exciter...');
    buffer = applyExciter(buffer);
  }

  // 3. Tape Warmth (Multiband Saturation)
  if (settings.tapeWarmth) {
    report(0.42, 'Applying multiband saturation...');
    buffer = applyTapeWarmth(buffer);
  }

  // 4. Add Punch (Multiband Transient Shaper)
  if (settings.addPunch) {
    report(0.54, 'Applying multiband transient...');
    buffer = applyMultibandTransient(buffer);
  }

  if (mode === 'preview') {
    const lufs = measureLUFS(buffer);
    report(1.0, 'Complete');
    return { buffer, lufs, measuredLufs: lufs };
  }

  // 5. Final Filters (HPF 30Hz if Clean Low End + LPF 18kHz cleanup)
  report(0.60, 'Applying final filters...');
  buffer = applyFinalFilters(buffer, {
    highpass: !!settings.cleanLowEnd,
    lowpass: true
  });

  // 6. 5-Band Parametric EQ + Cut Mud
  report(0.65, 'Applying EQ...');
  buffer = applyParametricEQ(buffer, settings);

  // 7. Glue Compressor
  if (settings.glueCompression) {
    report(0.70, 'Applying glue compressor...');
    buffer = applyGlueCompressor(buffer, {
      threshold: -18,
      ratio: 3,
      attack: 0.02,
      release: 0.25,
      knee: 10
    });
  }

  // 8. Stereo Processing (M/S Width + Mono Bass below 200Hz)
  if (buffer.numberOfChannels === 2) {
    const stereoWidthValue = Number(settings.stereoWidth);
    const width = Number.isFinite(stereoWidthValue) ? stereoWidthValue / 100 : 1.0;
    const clampedWidth = Math.max(0, Math.min(2, width));
    const bassMono = !!settings.centerBass;

    if (bassMono || Math.abs(clampedWidth - 1.0) > 1e-6) {
      report(0.74, 'Applying stereo processing...');
      buffer = adjustStereoWidth(buffer, clampedWidth, bassMono, 200);
    }
  }

  // 9. LUFS Normalization (gain-only; peak control happens below)
  if (settings.normalizeLoudness && Number.isFinite(Number(settings.targetLufs))) {
    report(0.78, 'Normalizing loudness...');
    buffer = normalizeToLUFS(buffer, Number(settings.targetLufs), 0, { skipLimiter: true });
  }

  // 10. Mastering Soft Clipper
  if (settings.truePeakLimit) {
    report(0.86, 'Applying soft clipper...');
    const ceiling = Number.isFinite(Number(settings.truePeakCeiling))
      ? Number(settings.truePeakCeiling)
      : LIMITER_DEFAULTS.CEILING_DB;
    buffer = applyMasteringSoftClip(buffer, {
      ceiling,
      drive: 1.5
    });
  }

  // 11. Lookahead True Peak Limiter
  if (settings.truePeakLimit) {
    report(0.93, 'Applying true peak limiter...');
    const ceiling = Number.isFinite(Number(settings.truePeakCeiling))
      ? Number(settings.truePeakCeiling)
      : LIMITER_DEFAULTS.CEILING_DB;
    const ceilingLinear = Math.pow(10, ceiling / 20);
    buffer = applyLookaheadLimiter(
      buffer,
      ceilingLinear,
      LIMITER_DEFAULTS.LOOKAHEAD_MS,
      LIMITER_DEFAULTS.RELEASE_MS,
      LIMITER_DEFAULTS.KNEE_DB,
      true
    );
  }

  const finalLufs = measureLUFS(buffer);
  report(1.0, 'Complete');

  return {
    buffer,
    lufs: finalLufs,
    measuredLufs: finalLufs
  };
}
