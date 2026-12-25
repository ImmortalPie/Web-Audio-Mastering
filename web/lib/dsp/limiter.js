/**
 * Limiter Module
 * Two-stage lookahead limiter with soft-knee saturation
 */

import { LIMITER_DEFAULTS } from './constants.js';
import { calculateTruePeakSample } from './true-peak.js';
import { interpolateCatmullRom } from './utils.js';

/**
 * Apply soft-knee limiting curve using tanh sigmoid
 * Provides transparent peak control without hard clipping distortion
 *
 * The curve has three regions:
 * 1. Below knee start: Linear passthrough (unity gain)
 * 2. In the knee: Smooth polynomial blend
 * 3. Above ceiling: Soft saturation using tanh (asymptotic approach to 1.0)
 *
 * @param {number} sample - Input sample value
 * @param {number} ceiling - Target ceiling in linear (e.g., 0.891 for -1dBTP)
 * @param {number} kneeDB - Soft knee width in dB (default 3dB, range 0-12)
 * @returns {number} Limited sample value
 */
export function applySoftKneeCurve(sample, ceiling, kneeDB = LIMITER_DEFAULTS.KNEE_DB) {
  const absSample = Math.abs(sample);

  if (kneeDB <= 0) {
    return absSample <= ceiling ? sample : Math.sign(sample) * ceiling;
  }

  // Calculate knee start below ceiling
  const kneeRatio = Math.pow(10, kneeDB / 20);
  const kneeStart = ceiling / kneeRatio;

  // Below knee start: pure linear passthrough
  if (absSample <= kneeStart) {
    return sample;
  }

  // Above knee start: C1-smooth tanh compression approaching ceiling (never boosts, never exceeds ceiling)
  const excess = absSample - kneeStart;
  const headroom = Math.max(1e-6, ceiling - kneeStart);
  const output = kneeStart + headroom * Math.tanh(excess / headroom);

  return Math.sign(sample) * Math.min(ceiling, output);
}

/**
 * Apply soft-knee curve and enforce 4x oversampled true-peak ceiling
 * Uses Catmull-Rom interpolation aligned to the exact sample span (i, i+1).
 *
 * @param {Float32Array} input - Input sample array
 * @param {number} ceiling - Ceiling in linear
 * @param {number} kneeDB - Knee width in dB
 * @returns {Float32Array} Processed output (same length as input)
 */
export function applySoftKneeOversampled(input, ceiling, kneeDB = LIMITER_DEFAULTS.KNEE_DB) {
  const length = input.length;
  const output = new Float32Array(length);

  // Stage A: sample-level soft knee safety
  for (let i = 0; i < length; i++) {
    output[i] = applySoftKneeCurve(input[i], ceiling, kneeDB);
  }

  // Stage B: 4x oversampled inter-sample peak guard aligned to span [i, i+1]
  // Run two quick passes so neighboring adjustments settle cleanly below ceiling.
  for (let pass = 0; pass < 2; pass++) {
    let anyOver = false;
    for (let i = 1; i < length - 2; i++) {
      const y0 = output[i - 1];
      const y1 = output[i];
      const y2 = output[i + 1];
      const y3 = output[i + 2];

      let maxInterp = Math.max(Math.abs(y1), Math.abs(y2));
      for (let j = 1; j <= 3; j++) {
        const interp = Math.abs(interpolateCatmullRom(y0, y1, y2, y3, j * 0.25));
        if (interp > maxInterp) maxInterp = interp;
      }

      if (maxInterp > ceiling) {
        const scale = (ceiling / maxInterp) * 0.999;
        output[i] *= scale;
        output[i + 1] *= scale;
        anyOver = true;
      }
    }
    if (!anyOver) break;
  }

  return output;
}

/**
 * Two-Stage Lookahead Limiter with Soft-Knee Safety
 *
 * Stage 1: Lookahead gain reduction
 * - Uses true-peak detection with 4x oversampling
 * - Sees peaks coming and reduces gain before they hit
 * - Smooth attack/release envelope for transparency
 *
 * Stage 2: Soft-knee saturation safety net
 * - Catches any remaining peaks that slip through
 * - Uses tanh sigmoid curve - no hard clipping
 * - Oversampled to handle inter-sample peaks
 *
 * Stage 3: Transient-aware gain adjustment (optional)
 * - Detects high crest factor (transient) regions
 * - Applies gentler limiting to preserve transient punch
 *
 * @param {AudioBuffer} audioBuffer - Input AudioBuffer
 * @param {number} ceilingLinear - Ceiling in linear scale (e.g., 0.891 for -1dBTP)
 * @param {number} lookaheadMs - Lookahead time in milliseconds (default 3ms)
 * @param {number} releaseMs - Release time in milliseconds (default 100ms)
 * @param {number} kneeDB - Soft knee width in dB (default 3dB)
 * @param {boolean} preserveTransients - Apply gentler limiting on transients (default true)
 * @returns {AudioBuffer} New AudioBuffer with limiting applied
 */
export function applyLookaheadLimiter(
  audioBuffer,
  ceilingLinear = LIMITER_DEFAULTS.CEILING_LINEAR,
  lookaheadMs = LIMITER_DEFAULTS.LOOKAHEAD_MS,
  releaseMs = LIMITER_DEFAULTS.RELEASE_MS,
  kneeDB = LIMITER_DEFAULTS.KNEE_DB,
  preserveTransients = LIMITER_DEFAULTS.PRESERVE_TRANSIENTS
) {
  const sampleRate = audioBuffer.sampleRate;
  const numChannels = audioBuffer.numberOfChannels;
  const length = audioBuffer.length;

  const lookaheadSamples = Math.floor(sampleRate * lookaheadMs / 1000);
  const releaseCoef = Math.exp(-1 / (releaseMs * sampleRate / 1000));

  // Get channel data
  const channels = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(audioBuffer.getChannelData(ch));
  }

  // =========================================================================
  // Stage 0 (optional): Analyze transients for crest factor detection
  // =========================================================================
  let transientMap = null;
  if (preserveTransients) {
    transientMap = new Float32Array(length);
    const windowMs = 10;
    const windowSamples = Math.floor(sampleRate * windowMs / 1000);

    // Calculate RMS envelope
    const rmsEnvelope = new Float32Array(length);
    let rmsSum = 0;

    for (let i = 0; i < length; i++) {
      let sampleSum = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sampleSum += channels[ch][i] * channels[ch][i];
      }
      sampleSum /= numChannels;

      rmsSum += sampleSum;
      if (i >= windowSamples) {
        let oldSum = 0;
        for (let ch = 0; ch < numChannels; ch++) {
          oldSum += channels[ch][i - windowSamples] * channels[ch][i - windowSamples];
        }
        rmsSum -= oldSum / numChannels;
      }

      const windowSize = Math.min(i + 1, windowSamples);
      rmsEnvelope[i] = Math.sqrt(rmsSum / windowSize);
    }

    // Calculate peak envelope
    const peakEnvelope = new Float32Array(length);
    const peakAttack = Math.exp(-1 / (0.001 * sampleRate));
    const peakRelease = Math.exp(-1 / (0.050 * sampleRate));
    let peakLevel = 0;

    for (let i = 0; i < length; i++) {
      let peak = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        peak = Math.max(peak, Math.abs(channels[ch][i]));
      }

      if (peak > peakLevel) {
        peakLevel = peakAttack * peakLevel + (1 - peakAttack) * peak;
      } else {
        peakLevel = peakRelease * peakLevel + (1 - peakRelease) * peak;
      }
      peakEnvelope[i] = peakLevel;
    }

    // Calculate transient map from crest factor
    const transientThresholdDB = 10;
    for (let i = 0; i < length; i++) {
      if (rmsEnvelope[i] > 0.0001) {
        const crestFactorDB = 20 * Math.log10(peakEnvelope[i] / rmsEnvelope[i]);
        transientMap[i] = Math.min(1, Math.max(0, (crestFactorDB - 6) / (transientThresholdDB - 6)));
      } else {
        transientMap[i] = 0;
      }
    }
  }

  // =========================================================================
  // Stage 1: Time-aligned 4x true-peak envelope + lookahead gain reduction
  // =========================================================================
  const peakAt = new Float32Array(length);
  for (let ch = 0; ch < numChannels; ch++) {
    const data = channels[ch];
    for (let i = 0; i < length; i++) {
      const absVal = Math.abs(data[i]);
      if (absVal > peakAt[i]) peakAt[i] = absVal;
    }
    const quad = [0, 0, 0, 0];
    for (let i = 1; i < length - 2; i++) {
      quad[0] = data[i - 1];
      quad[1] = data[i];
      quad[2] = data[i + 1];
      quad[3] = data[i + 2];
      const tp = calculateTruePeakSample(quad);
      if (tp > peakAt[i]) peakAt[i] = tp;
      if (tp > peakAt[i + 1]) peakAt[i + 1] = tp;
    }
  }

  const gainEnvelope = new Float32Array(length);
  gainEnvelope.fill(1.0);
  const safeLookahead = Math.max(1, lookaheadSamples);

  for (let i = 0; i < length; i++) {
    const truePeak = peakAt[i];
    if (truePeak <= ceilingLinear) continue;

    const requiredGain = ceilingLinear / truePeak;
    if (requiredGain < gainEnvelope[i]) {
      const targetIndex = Math.max(0, i - safeLookahead);
      const startGain = gainEnvelope[targetIndex];
      const span = i - targetIndex;

      if (startGain > requiredGain && span > 0) {
        for (let j = targetIndex; j <= i; j++) {
          const progress = (j - targetIndex) / span;
          const smoothedGain = startGain + (requiredGain - startGain) * progress;
          if (smoothedGain < gainEnvelope[j]) {
            gainEnvelope[j] = smoothedGain;
          }
        }
      } else {
        for (let j = targetIndex; j <= i; j++) {
          if (requiredGain < gainEnvelope[j]) {
            gainEnvelope[j] = requiredGain;
          }
        }
      }
    }
  }

  // =========================================================================
  // Stage 1b: Smooth the gain envelope (release — faster recovery after transients)
  // =========================================================================
  const fastReleaseCoef = Math.exp(-1 / (Math.max(25, releaseMs * 0.4) * sampleRate / 1000));
  let currentGain = 1.0;
  for (let i = 0; i < length; i++) {
    if (gainEnvelope[i] < currentGain) {
      currentGain = gainEnvelope[i];
    } else {
      const coef = (preserveTransients && transientMap && transientMap[i] > 0.5)
        ? fastReleaseCoef
        : releaseCoef;
      const recovered = coef * currentGain + (1 - coef) * 1.0;
      currentGain = Math.min(gainEnvelope[i], Math.min(recovered, 1.0));
    }
    gainEnvelope[i] = currentGain;
  }

  // =========================================================================
  // Stage 2: Apply gain envelope and soft-knee saturation
  // =========================================================================
  const outputBuffer = new AudioBuffer({
    numberOfChannels: numChannels,
    length: length,
    sampleRate: sampleRate
  });

  for (let ch = 0; ch < numChannels; ch++) {
    const input = channels[ch];
    const output = outputBuffer.getChannelData(ch);

    // Apply gain reduction
    for (let i = 0; i < length; i++) {
      output[i] = input[i] * gainEnvelope[i];
    }

    // Apply soft-knee curve with oversampling as final safety
    const softKneeOutput = applySoftKneeOversampled(output, ceilingLinear, kneeDB);
    for (let i = 0; i < length; i++) {
      output[i] = softKneeOutput[i];
    }
  }

  // =========================================================================
  // Logging
  // =========================================================================
  let minGain = 1.0;
  let softKneeActive = false;
  for (let i = 0; i < length; i++) {
    if (gainEnvelope[i] < minGain) minGain = gainEnvelope[i];
  }

  for (let ch = 0; ch < numChannels; ch++) {
    const output = outputBuffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      if (Math.abs(output[i]) > ceilingLinear * 0.99) {
        softKneeActive = true;
        break;
      }
    }
    if (softKneeActive) break;
  }

  if (minGain < 1.0) {
    console.log('[Limiter] Stage 1 - Max gain reduction:', (20 * Math.log10(minGain)).toFixed(2), 'dB');
  }
  if (softKneeActive) {
    console.log('[Limiter] Stage 2 - Soft-knee saturation active');
  }

  return outputBuffer;
}
