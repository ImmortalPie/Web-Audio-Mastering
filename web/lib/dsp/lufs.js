/**
 * LUFS Loudness Measurement Module
 * ITU-R BS.1770-4 compliant loudness measurement
 */

import { LUFS_CONSTANTS } from './constants.js';
import { applyBiquadFilter } from './utils.js';

/**
 * Exact ITU-R BS.1770-4 K-weighting Stage 1 (pre-filter high-shelf) coefficients
 * Works accurately at any sample rate (44.1 kHz, 48 kHz, 96 kHz, etc.)
 */
function calcKWeightingShelfCoeffs(sampleRate) {
  const db = 3.999843853973347;
  const f0 = 1681.974450955533;
  const Q = 0.7071752369554196;
  const K = Math.tan(Math.PI * f0 / sampleRate);
  const Vh = Math.pow(10, db / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0 = 1 + K / Q + K * K;

  return {
    b0: (Vh + Vb * K / Q + K * K) / a0,
    b1: 2 * (K * K - Vh) / a0,
    b2: (Vh - Vb * K / Q + K * K) / a0,
    a1: 2 * (K * K - 1) / a0,
    a2: (1 - K / Q + K * K) / a0
  };
}

/**
 * Exact ITU-R BS.1770-4 K-weighting Stage 2 (RLB high-pass) coefficients
 */
function calcKWeightingHighPassCoeffs(sampleRate) {
  const f0 = 38.13547087602444;
  const Q = 0.5003270373238773;
  const K = Math.tan(Math.PI * f0 / sampleRate);
  const a0 = 1 + K / Q + K * K;

  return {
    b0: 1.0,
    b1: -2.0,
    b2: 1.0,
    a1: 2 * (K * K - 1) / a0,
    a2: (1 - K / Q + K * K) / a0
  };
}

/**
 * Measure integrated loudness (LUFS) of an AudioBuffer
 * Based on ITU-R BS.1770-4
 *
 * @param {AudioBuffer} audioBuffer - Input audio buffer
 * @param {number} fallbackLufs - Value to return if audio too short (default -14)
 * @returns {number} Integrated loudness in LUFS
 */
export function measureLUFS(audioBuffer, fallbackLufs = -14) {
  const sampleRate = audioBuffer.sampleRate;
  const numChannels = audioBuffer.numberOfChannels;
  const length = audioBuffer.length;

  // Minimum block size required for LUFS measurement
  if (audioBuffer.duration < LUFS_CONSTANTS.BLOCK_SIZE_SEC) {
    console.warn(`[LUFS] Audio too short for reliable measurement (< ${LUFS_CONSTANTS.BLOCK_SIZE_SEC * 1000}ms)`);
    return fallbackLufs;
  }

  const channels = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(audioBuffer.getChannelData(ch));
  }

  // Apply exact ITU-R BS.1770-4 K-weighting filters
  const highShelfCoeffs = calcKWeightingShelfCoeffs(sampleRate);
  const highPassCoeffs = calcKWeightingHighPassCoeffs(sampleRate);

  const filteredChannels = channels.map(ch => {
    let filtered = applyBiquadFilter(ch, highShelfCoeffs);
    filtered = applyBiquadFilter(filtered, highPassCoeffs);
    return filtered;
  });

  // Calculate mean square per block with overlap (ITU-R BS.1770-4)
  const blockSize = Math.floor(sampleRate * LUFS_CONSTANTS.BLOCK_SIZE_SEC);
  const hopSize = Math.floor(sampleRate * LUFS_CONSTANTS.BLOCK_SIZE_SEC * (1 - LUFS_CONSTANTS.BLOCK_OVERLAP));
  const blocks = [];

  for (let start = 0; start + blockSize <= length; start += hopSize) {
    let blockEnergy = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      const channelData = filteredChannels[ch];
      let chSumSquares = 0;
      for (let i = start; i < start + blockSize; i++) {
        chSumSquares += channelData[i] * channelData[i];
      }
      // ITU-R BS.1770-4 sums weighted channel mean squares (G_i = 1.0 for L/R/C)
      blockEnergy += chSumSquares / blockSize;
    }
    blocks.push(blockEnergy);
  }

  if (blocks.length === 0) return -Infinity;

  // Absolute threshold gating (blocks below -70 LUFS are ignored)
  let gatedBlocks = blocks.filter(ms => ms > LUFS_CONSTANTS.ABSOLUTE_GATE_LINEAR);
  if (gatedBlocks.length === 0) return -Infinity;

  // Relative threshold gating (-10 dB below ungated mean)
  const ungatedMean = gatedBlocks.reduce((a, b) => a + b, 0) / gatedBlocks.length;
  gatedBlocks = gatedBlocks.filter(ms => ms > ungatedMean * LUFS_CONSTANTS.RELATIVE_GATE_OFFSET);
  if (gatedBlocks.length === 0) return -Infinity;

  // Calculate integrated loudness
  const gatedMean = gatedBlocks.reduce((a, b) => a + b, 0) / gatedBlocks.length;
  return LUFS_CONSTANTS.LOUDNESS_OFFSET + 10 * Math.log10(gatedMean);
}

/**
 * Measure short-term loudness (3 second window)
 *
 * @param {AudioBuffer} audioBuffer - Input audio buffer
 * @param {number} position - Position in seconds
 * @returns {number} Short-term loudness in LUFS
 */
export function measureShortTermLUFS(audioBuffer, position = 0) {
  const sampleRate = audioBuffer.sampleRate;
  const windowMs = 3000; // 3 second window
  const windowSamples = Math.floor(sampleRate * windowMs / 1000);
  const startSample = Math.floor(position * sampleRate);
  const endSample = Math.min(startSample + windowSamples, audioBuffer.length);

  if (endSample - startSample < windowSamples * 0.5) {
    return -Infinity;
  }

  // Create a temporary buffer with the window
  const numChannels = audioBuffer.numberOfChannels;
  const tempBuffer = new AudioBuffer({
    numberOfChannels: numChannels,
    length: endSample - startSample,
    sampleRate: sampleRate
  });

  for (let ch = 0; ch < numChannels; ch++) {
    const source = audioBuffer.getChannelData(ch);
    const dest = tempBuffer.getChannelData(ch);
    for (let i = 0; i < dest.length; i++) {
      dest[i] = source[startSample + i];
    }
  }

  return measureLUFS(tempBuffer);
}

/**
 * Measure momentary loudness (400ms window)
 *
 * @param {AudioBuffer} audioBuffer - Input audio buffer
 * @param {number} position - Position in seconds
 * @returns {number} Momentary loudness in LUFS
 */
export function measureMomentaryLUFS(audioBuffer, position = 0) {
  const sampleRate = audioBuffer.sampleRate;
  const windowMs = 400; // 400ms window
  const windowSamples = Math.floor(sampleRate * windowMs / 1000);
  const startSample = Math.floor(position * sampleRate);
  const endSample = Math.min(startSample + windowSamples, audioBuffer.length);

  if (endSample - startSample < windowSamples * 0.5) {
    return -Infinity;
  }

  const numChannels = audioBuffer.numberOfChannels;
  const channels = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(audioBuffer.getChannelData(ch).subarray(startSample, endSample));
  }

  // Apply exact ITU-R BS.1770-4 K-weighting filters
  const highShelfCoeffs = calcKWeightingShelfCoeffs(sampleRate);
  const highPassCoeffs = calcKWeightingHighPassCoeffs(sampleRate);

  let sumSquares = 0;
  for (let ch = 0; ch < numChannels; ch++) {
    let filtered = applyBiquadFilter(channels[ch], highShelfCoeffs);
    filtered = applyBiquadFilter(filtered, highPassCoeffs);
    for (let i = 0; i < filtered.length; i++) {
      sumSquares += filtered[i] * filtered[i];
    }
  }

  const meanSquare = sumSquares / (endSample - startSample);
  if (meanSquare <= 0) return -Infinity;

  return LUFS_CONSTANTS.LOUDNESS_OFFSET + 10 * Math.log10(meanSquare);
}
