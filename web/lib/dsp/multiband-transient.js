/**
 * Multiband Transient Shaper
 * Applies transient shaping per frequency band for punch and snap
 *
 * Uses Linkwitz-Riley crossover filters and envelope followers
 * to detect and shape transients independently per band.
 */

/**
 * Apply multiband transient shaping to an AudioBuffer
 * @param {AudioBuffer} buffer - Input audio buffer
 * @param {Function} onProgress - Progress callback (0-1)
 * @returns {AudioBuffer} - Processed audio buffer
 */
export function applyMultibandTransient(buffer, onProgress = () => { }) {
  const sampleRate = buffer.sampleRate;
  const numChannels = buffer.numberOfChannels;
  const length = buffer.length;

  // Crossover frequencies
  const f1 = 200;   // Low-Mid crossover
  const f2 = 4000;  // Mid-High crossover

  // Band settings (calibrated for fast attack / smooth release gain shaping)
  const bands = {
    low: {
      fastAttack: 0.005,      // 5ms
      fastRelease: 0.050,     // 50ms
      slowAttack: 0.025,      // 25ms
      slowRelease: 0.250,     // 250ms
      transientGain: 2.5,     // +2.5dB kick/bass punch
      sustainGain: -1,        // -1dB tighten low-end bloom
      attackSmooth: 0.002,    // 2ms fast attack so punch isn't smeared
      releaseSmooth: 0.025    // 25ms smooth decay
    },
    mid: {
      fastAttack: 0.001,      // 1ms snare/vocal attack
      fastRelease: 0.040,     // 40ms
      slowAttack: 0.020,      // 20ms
      slowRelease: 0.200,     // 200ms
      transientGain: 3.5,     // +3.5dB crisp snap without harshness
      sustainGain: 0,         // 0dB
      attackSmooth: 0.0015,   // 1.5ms fast attack
      releaseSmooth: 0.020    // 20ms smooth decay
    },
    high: {
      fastAttack: 0.003,      // 3ms
      fastRelease: 0.030,     // 30ms
      slowAttack: 0.015,      // 15ms
      slowRelease: 0.150,     // 150ms
      transientGain: 1.0,     // +1dB subtle top-end definition
      sustainGain: 0,         // 0dB
      attackSmooth: 0.0015,   // 1.5ms
      releaseSmooth: 0.020    // 20ms
    }
  };

  // Create output buffer (using AudioBuffer directly, works in both main thread and workers)
  const outputBuffer = new AudioBuffer({
    numberOfChannels: numChannels,
    length: length,
    sampleRate: sampleRate
  });

  // 1. Split all channels into 3 LR4 bands
  const lowBands = [];
  const midBands = [];
  const highBands = [];

  for (let ch = 0; ch < numChannels; ch++) {
    const input = buffer.getChannelData(ch);
    const lowBand = new Float32Array(length);
    const midBand = new Float32Array(length);
    const highBand = new Float32Array(length);

    splitBands(input, lowBand, midBand, highBand, f1, f2, sampleRate);
    lowBands.push(lowBand);
    midBands.push(midBand);
    highBands.push(highBand);
  }
  onProgress(0.35);

  // 2. Compute stereo-linked transient gain curves per band (preserves stereo image)
  const lowGains = computeLinkedTransientGain(lowBands, bands.low, sampleRate);
  onProgress(0.55);
  const midGains = computeLinkedTransientGain(midBands, bands.mid, sampleRate);
  onProgress(0.75);
  const highGains = computeLinkedTransientGain(highBands, bands.high, sampleRate);
  onProgress(0.9);

  // 3. Apply shared per-band gain curves and sum bands back together
  for (let ch = 0; ch < numChannels; ch++) {
    const lowBand = lowBands[ch];
    const midBand = midBands[ch];
    const highBand = highBands[ch];
    const output = outputBuffer.getChannelData(ch);

    for (let i = 0; i < length; i++) {
      output[i] = lowBand[i] * lowGains[i] + midBand[i] * midGains[i] + highBand[i] * highGains[i];
    }
  }

  onProgress(1);
  return outputBuffer;
}

/**
 * Split audio into 3 bands using Linkwitz-Riley crossover
 */
function splitBands(input, low, mid, high, f1, f2, sampleRate) {
  const length = input.length;

  // Linkwitz-Riley is two cascaded Butterworth filters
  // We'll use biquad lowpass/highpass filters cascaded

  // First crossover at f1 (200Hz)
  const lp1a = createBiquadCoeffs('lowpass', f1, sampleRate, 0.707);
  const lp1b = createBiquadCoeffs('lowpass', f1, sampleRate, 0.707);
  const hp1a = createBiquadCoeffs('highpass', f1, sampleRate, 0.707);
  const hp1b = createBiquadCoeffs('highpass', f1, sampleRate, 0.707);

  // Second crossover at f2 (4000Hz)
  const lp2a = createBiquadCoeffs('lowpass', f2, sampleRate, 0.707);
  const lp2b = createBiquadCoeffs('lowpass', f2, sampleRate, 0.707);
  const hp2a = createBiquadCoeffs('highpass', f2, sampleRate, 0.707);
  const hp2b = createBiquadCoeffs('highpass', f2, sampleRate, 0.707);

  // Temp buffers
  const temp1 = new Float32Array(length);
  const temp2 = new Float32Array(length);
  const midLow = new Float32Array(length);

  // Low band: cascaded lowpass at f1
  applyBiquad(input, temp1, lp1a);
  applyBiquad(temp1, low, lp1b);

  // High-passed at f1
  applyBiquad(input, temp1, hp1a);
  applyBiquad(temp1, temp2, hp1b);

  // Mid band: highpass at f1, then lowpass at f2
  applyBiquad(temp2, temp1, lp2a);
  applyBiquad(temp1, mid, lp2b);

  // High band: highpass at f2
  applyBiquad(temp2, temp1, hp2a);
  applyBiquad(temp1, high, hp2b);
}

/**
 * Create biquad filter coefficients
 */
function createBiquadCoeffs(type, freq, sampleRate, Q) {
  const w0 = 2 * Math.PI * freq / sampleRate;
  const cosw0 = Math.cos(w0);
  const sinw0 = Math.sin(w0);
  const alpha = sinw0 / (2 * Q);

  let b0, b1, b2, a0, a1, a2;

  if (type === 'lowpass') {
    b0 = (1 - cosw0) / 2;
    b1 = 1 - cosw0;
    b2 = (1 - cosw0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosw0;
    a2 = 1 - alpha;
  } else { // highpass
    b0 = (1 + cosw0) / 2;
    b1 = -(1 + cosw0);
    b2 = (1 + cosw0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosw0;
    a2 = 1 - alpha;
  }

  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
    x1: 0, x2: 0, y1: 0, y2: 0
  };
}

/**
 * Apply biquad filter to signal
 */
function applyBiquad(input, output, coeffs) {
  const { b0, b1, b2, a1, a2 } = coeffs;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;

  for (let i = 0; i < input.length; i++) {
    const x0 = input[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;

    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;

    output[i] = y0;
  }
}

/**
 * Compute stereo-linked transient gain curve for a frequency band
 */
function computeLinkedTransientGain(bandChannels, settings, sampleRate) {
  const numChannels = bandChannels.length;
  const length = bandChannels[0].length;
  const gainCurve = new Float32Array(length);

  // Convert time constants to coefficients
  const fastAttackCoeff = Math.exp(-1 / (settings.fastAttack * sampleRate));
  const fastReleaseCoeff = Math.exp(-1 / (settings.fastRelease * sampleRate));
  const slowAttackCoeff = Math.exp(-1 / (settings.slowAttack * sampleRate));
  const slowReleaseCoeff = Math.exp(-1 / (settings.slowRelease * sampleRate));
  const attackSmoothCoeff = Math.exp(-1 / (settings.attackSmooth * sampleRate));
  const releaseSmoothCoeff = Math.exp(-1 / (settings.releaseSmooth * sampleRate));

  // Convert dB gains to linear
  const transientGainLinear = Math.pow(10, settings.transientGain / 20);
  const sustainGainLinear = Math.pow(10, settings.sustainGain / 20);

  let fastEnv = 0;
  let slowEnv = 0;
  let smoothedGain = 1;

  for (let i = 0; i < length; i++) {
    // Linked stereo peak detector across channels
    let absVal = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      const a = Math.abs(bandChannels[ch][i]);
      if (a > absVal) absVal = a;
    }

    // Fast envelope follower
    if (absVal > fastEnv) {
      fastEnv = fastAttackCoeff * fastEnv + (1 - fastAttackCoeff) * absVal;
    } else {
      fastEnv = fastReleaseCoeff * fastEnv + (1 - fastReleaseCoeff) * absVal;
    }

    // Slow envelope follower
    if (absVal > slowEnv) {
      slowEnv = slowAttackCoeff * slowEnv + (1 - slowAttackCoeff) * absVal;
    } else {
      slowEnv = slowReleaseCoeff * slowEnv + (1 - slowReleaseCoeff) * absVal;
    }

    const diff = fastEnv - slowEnv;

    let targetGain = 1;
    if (diff > 0) {
      const transientStrength = slowEnv > 0.0001
        ? Math.min(diff / slowEnv, 1)
        : Math.min(diff / 0.0001, 1);
      targetGain = 1 + (transientGainLinear - 1) * transientStrength;
    } else {
      const sustainStrength = slowEnv > 0.0001
        ? Math.min(-diff / slowEnv, 1)
        : Math.min(-diff / 0.0001, 1);
      targetGain = 1 + (sustainGainLinear - 1) * sustainStrength;
    }

    // Fast attack smoothing on transients, gentle release smoothing on decay
    const smoothCoeff = targetGain > smoothedGain ? attackSmoothCoeff : releaseSmoothCoeff;
    smoothedGain = smoothCoeff * smoothedGain + (1 - smoothCoeff) * targetGain;
    gainCurve[i] = smoothedGain;
  }

  return gainCurve;
}

export default applyMultibandTransient;
