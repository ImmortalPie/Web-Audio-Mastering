/**
 * Soft Clipper
 * Gentle peak shaving using saturation curves
 *
 * Designed to reduce peak-to-loudness ratio before limiting,
 * allowing louder masters without heavy limiter pumping.
 */

import { dbToLinear, linearToDb, interpolateCatmullRom } from './utils.js';

/**
 * Soft clipper defaults
 */
export const SOFT_CLIPPER_DEFAULTS = {
  threshold: -6,      // dB - start clipping above this
  ceiling: -0.5,      // dB - absolute maximum output
  knee: 3,            // dB - soft knee width
  drive: 1.5,         // Saturation intensity (1.0 = gentle, 2.0 = aggressive)
  mix: 1.0            // Wet/dry mix (1.0 = full wet)
};

/**
 * Soft clipping curve using tanh saturation
 * @param {number} sample - Input sample
 * @param {number} threshold - Threshold in linear
 * @param {number} ceiling - Ceiling in linear
 * @param {number} drive - Drive amount
 * @param {number} knee - Knee width in linear ratio
 * @returns {number} Clipped sample
 */
function softClipSample(sample, threshold, ceiling, drive, knee) {
  const sign = Math.sign(sample);
  const abs = Math.abs(sample);

  if (abs <= threshold) {
    // Below threshold - pass through
    return sample;
  }

  // Calculate how far above threshold
  const excess = abs - threshold;
  const range = ceiling - threshold;

  if (range <= 0) {
    // Edge case - ceiling at or below threshold
    return sign * Math.min(abs, ceiling);
  }

  // Normalize excess to 0-1+ range
  const normalized = excess / range;

  // Apply tanh saturation with drive
  // tanh approaches 1 asymptotically, so output approaches ceiling
  const saturated = Math.tanh(normalized * drive);

  // Map back to threshold-ceiling range
  const output = threshold + saturated * range;

  return sign * Math.min(output, ceiling);
}

/**
 * Apply soft clipping to an AudioBuffer
 * @param {AudioBuffer} buffer - Input audio buffer
 * @param {Object} options - Clipper options
 * @param {Function} onProgress - Progress callback (0-1)
 * @returns {AudioBuffer} Clipped audio buffer
 */
export function applySoftClip(buffer, options = {}, onProgress = null) {
  const {
    threshold = SOFT_CLIPPER_DEFAULTS.threshold,
    ceiling = SOFT_CLIPPER_DEFAULTS.ceiling,
    knee = SOFT_CLIPPER_DEFAULTS.knee,
    drive = SOFT_CLIPPER_DEFAULTS.drive,
    mix = SOFT_CLIPPER_DEFAULTS.mix
  } = options;

  const thresholdLin = dbToLinear(threshold);
  const ceilingLin = dbToLinear(ceiling);
  const kneeLin = dbToLinear(knee) - 1; // Convert dB knee to ratio

  const numChannels = buffer.numberOfChannels;
  const length = buffer.length;

  // Create output buffer
  const outputBuffer = new AudioBuffer({
    numberOfChannels: numChannels,
    length: length,
    sampleRate: buffer.sampleRate
  });

  // Track clipping statistics
  let peakReduction = 0;
  let samplesClipped = 0;

  for (let ch = 0; ch < numChannels; ch++) {
    const input = buffer.getChannelData(ch);
    const output = outputBuffer.getChannelData(ch);

    for (let i = 0; i < length; i++) {
      const sample = input[i];
      const clipped = softClipSample(sample, thresholdLin, ceilingLin, drive, kneeLin);

      // Apply wet/dry mix
      output[i] = mix < 1 ? sample * (1 - mix) + clipped * mix : clipped;

      // Track stats
      if (Math.abs(clipped) < Math.abs(sample)) {
        samplesClipped++;
        peakReduction = Math.max(peakReduction, Math.abs(sample) - Math.abs(clipped));
      }
    }

    if (onProgress) {
      onProgress((ch + 1) / numChannels);
    }
  }

  const clippedPercent = (samplesClipped / (length * numChannels) * 100).toFixed(2);
  const reductionDb = peakReduction > 0 ? linearToDb(1 + peakReduction).toFixed(1) : '0.0';
  console.log(`[Soft Clipper] ${clippedPercent}% samples clipped, max reduction: ${reductionDb} dB`);

  return outputBuffer;
}

/**
 * Two-stage soft clipper for more transparent results
 * Stage 1: Gentle clip at higher threshold
 * Stage 2: Firmer clip closer to ceiling
 *
 * @param {AudioBuffer} buffer - Input audio buffer
 * @param {number} ceiling - Final ceiling in dB
 * @param {Function} onProgress - Progress callback
 * @returns {AudioBuffer} Clipped audio buffer
 */
export function applyTwoStageSoftClip(buffer, ceiling = -1, onProgress = null) {
  // Stage 1: Gentle clipping starting 6dB below ceiling
  let result = applySoftClip(buffer, {
    threshold: ceiling - 6,  // -7 dB if ceiling is -1
    ceiling: ceiling - 2,    // -3 dB if ceiling is -1
    drive: 1.2,
    mix: 1.0
  }, onProgress ? (p) => onProgress(p * 0.5) : null);

  // Stage 2: Firmer clipping closer to ceiling
  result = applySoftClip(result, {
    threshold: ceiling - 3,  // -4 dB if ceiling is -1
    ceiling: ceiling - 0.5,  // -1.5 dB if ceiling is -1
    drive: 1.8,
    mix: 1.0
  }, onProgress ? (p) => onProgress(0.5 + p * 0.5) : null);

  return result;
}

/**
 * Mastering-grade soft clipper
 * Gently shaves hot peaks between (ceiling - kneeDb) and ceiling using a C1-smooth
 * tanh transfer curve with zero-phase 2x oversampling applied only around clipped peaks.
 * Signals below threshold pass through bit-for-bit untouched (zero high-frequency rolloff).
 *
 * @param {AudioBuffer} buffer - Input audio buffer
 * @param {Object} options - Clipper options
 * @param {Function} onProgress - Progress callback
 * @returns {AudioBuffer} Clipped audio buffer
 */
export function applyMasteringSoftClip(buffer, options = {}, onProgress = null) {
  const {
    ceiling = -1,           // dB
    drive = 1.5,            // Higher drive = tighter/punchier knee closer to ceiling
    kneeDb = null           // Optional explicit knee width in dB below ceiling
  } = options;

  const sampleRate = buffer.sampleRate;
  const numChannels = buffer.numberOfChannels;
  const length = buffer.length;

  const ceilingLin = dbToLinear(ceiling);
  // Default knee is 3 dB below ceiling at drive=1.5; higher drive tightens the knee
  const effectiveKneeDb = kneeDb !== null
    ? Math.max(0.5, kneeDb)
    : Math.max(1.0, Math.min(6.0, 3.0 * (1.5 / Math.max(0.5, drive))));
  const thresholdLin = dbToLinear(ceiling - effectiveKneeDb);
  const headroom = Math.max(1e-6, ceilingLin - thresholdLin);

  // C1-smooth soft clipping curve: unity gain & slope 1.0 up to thresholdLin,
  // asymptotically approaching ceilingLin above thresholdLin.
  const saturate = (val) => {
    const abs = Math.abs(val);
    if (abs <= thresholdLin) return val;
    const excess = abs - thresholdLin;
    const clipped = thresholdLin + headroom * Math.tanh(excess / headroom);
    return Math.sign(val) * Math.min(clipped, ceilingLin);
  };

  const outputBuffer = new AudioBuffer({
    numberOfChannels: numChannels,
    length: length,
    sampleRate: sampleRate
  });

  for (let ch = 0; ch < numChannels; ch++) {
    const input = buffer.getChannelData(ch);
    const output = outputBuffer.getChannelData(ch);

    for (let i = 0; i < length; i++) {
      const p1 = i > 0 ? input[i - 1] : 0;
      const p2 = input[i];
      const p3 = i + 1 < length ? input[i + 1] : 0;

      // Fast transparent path: leave unclipped audio bit-exact (no averaging LPF!)
      if (Math.abs(p1) <= thresholdLin && Math.abs(p2) <= thresholdLin && Math.abs(p3) <= thresholdLin) {
        output[i] = p2;
        continue;
      }

      // Zero-phase 2x oversampled soft clipping around hot peaks to suppress aliasing
      const p0 = i > 1 ? input[i - 2] : 0;
      const p4 = i + 2 < length ? input[i + 2] : 0;

      const sPrev = interpolateCatmullRom(p0, p1, p2, p3, 0.5);
      const sNext = interpolateCatmullRom(p1, p2, p3, p4, 0.5);

      const satPrev = saturate(sPrev);
      const satCurr = saturate(p2);
      const satNext = saturate(sNext);

      output[i] = Math.max(-ceilingLin, Math.min(ceilingLin, 0.25 * satPrev + 0.5 * satCurr + 0.25 * satNext));
    }

    if (onProgress) {
      onProgress((ch + 1) / numChannels);
    }
  }

  return outputBuffer;
}
