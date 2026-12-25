import { beforeAll, describe, expect, it } from 'vitest';
import {
  measureLUFS,
  findTruePeak,
  applyExciter,
  applyMasteringSoftClip,
  applySoftKneeCurve,
  applyLookaheadLimiter,
  HybridDynamicProcessor,
  applyMultibandTransient,
  applyParametricEQ,
  applyGlueCompressor,
  processMasteringChain,
  dbToLinear
} from './index.js';

class TestAudioBuffer {
  constructor({ numberOfChannels, length, sampleRate }) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this._channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }

  getChannelData(channel) {
    return this._channels[channel];
  }

  copyToChannel(source, channel, startInChannel = 0) {
    this._channels[channel].set(source, startInChannel);
  }
}

beforeAll(() => {
  globalThis.AudioBuffer = TestAudioBuffer;
});

function makeSineBuffer({ sampleRate = 48000, durationSec = 1.0, freq = 997, amplitude = 1.0, channels = 2 }) {
  const length = Math.floor(sampleRate * durationSec);
  const buf = new TestAudioBuffer({ numberOfChannels: channels, length, sampleRate });
  for (let ch = 0; ch < channels; ch++) {
    const data = buf.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      data[i] = amplitude * Math.sin(2 * Math.PI * freq * i / sampleRate);
    }
  }
  return buf;
}

describe('ITU-R BS.1770-4 LUFS measurement', () => {
  it('sums stereo channel energies (+3.01 dB louder than mono)', () => {
    const mono = makeSineBuffer({ channels: 1, freq: 997, amplitude: 1.0, durationSec: 1.2 });
    const stereo = makeSineBuffer({ channels: 2, freq: 997, amplitude: 1.0, durationSec: 1.2 });

    const monoLufs = measureLUFS(mono);
    const stereoLufs = measureLUFS(stereo);

    // ITU-R BS.1770-4 reference: 0 dBFS 997 Hz mono ≈ -3.01 LUFS, stereo ≈ 0.00 LUFS
    expect(monoLufs).toBeGreaterThan(-3.2);
    expect(monoLufs).toBeLessThan(-2.8);
    expect(stereoLufs).toBeGreaterThan(-0.2);
    expect(stereoLufs).toBeLessThan(0.2);
    expect(stereoLufs - monoLufs).toBeCloseTo(3.01, 1);
  });
});

describe('Exciter (Add Air)', () => {
  it('injects zero DC offset on silence', () => {
    const silence = new TestAudioBuffer({ numberOfChannels: 2, length: 4800, sampleRate: 48000 });
    const out = applyExciter(silence);
    for (let ch = 0; ch < 2; ch++) {
      const data = out.getChannelData(ch);
      let maxAbs = 0;
      for (let i = 0; i < data.length; i++) {
        maxAbs = Math.max(maxAbs, Math.abs(data[i]));
      }
      expect(maxAbs).toBeLessThan(1e-6);
    }
  });

  it('adds measurable upper-band harmonic lift at default mix', () => {
    const highs = makeSineBuffer({ freq: 10000, amplitude: 0.25, durationSec: 0.2 });
    const out = applyExciter(highs);

    const inData = highs.getChannelData(0);
    const outData = out.getChannelData(0);
    let inEnergy = 0;
    let outEnergy = 0;
    for (let i = 480; i < inData.length - 480; i++) {
      inEnergy += inData[i] * inData[i];
      outEnergy += outData[i] * outData[i];
    }
    const liftDb = 10 * Math.log10(outEnergy / inEnergy);
    expect(liftDb).toBeGreaterThan(0.5);
    expect(liftDb).toBeLessThan(3.0);
  });
});

describe('Soft Clipper', () => {
  it('passes signals below threshold bit-for-bit untouched (no high-frequency rolloff)', () => {
    // 14 kHz sine at -10 dBFS — strictly below -4 dB soft-clip threshold
    const clean = makeSineBuffer({ freq: 14000, amplitude: dbToLinear(-10), durationSec: 0.1 });
    const out = applyMasteringSoftClip(clean, { ceiling: -1, drive: 1.5 });

    const inData = clean.getChannelData(0);
    const outData = out.getChannelData(0);
    for (let i = 0; i < inData.length; i++) {
      expect(outData[i]).toBe(inData[i]);
    }
  });

  it('shaves hot peaks cleanly below the ceiling', () => {
    const hot = makeSineBuffer({ freq: 440, amplitude: dbToLinear(4), durationSec: 0.1 });
    const ceilingDb = -1;
    const ceilingLin = dbToLinear(ceilingDb);
    const out = applyMasteringSoftClip(hot, { ceiling: ceilingDb, drive: 1.5 });

    const outData = out.getChannelData(0);
    let maxAbs = 0;
    for (let i = 0; i < outData.length; i++) {
      maxAbs = Math.max(maxAbs, Math.abs(outData[i]));
    }
    expect(maxAbs).toBeLessThanOrEqual(ceilingLin + 1e-5);
    expect(maxAbs).toBeGreaterThan(dbToLinear(-4));
  });
});

describe('True Peak Limiter', () => {
  it('never boosts samples inside the soft knee and never exceeds ceiling', () => {
    const ceiling = dbToLinear(-1);
    for (let amp = 0; amp <= 2.0; amp += 0.05) {
      const limited = applySoftKneeCurve(amp, ceiling, 3);
      expect(limited).toBeLessThanOrEqual(amp + 1e-6);
      expect(limited).toBeLessThanOrEqual(ceiling + 1e-6);
    }
  });

  it('enforces true-peak ceiling across consecutive hot transient bursts', () => {
    const sampleRate = 48000;
    const length = sampleRate; // 1 second
    const buf = new TestAudioBuffer({ numberOfChannels: 2, length, sampleRate });

    // Two consecutive bursts separated by 2ms (inside 3ms lookahead window)
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        let s = 0.2 * Math.sin(2 * Math.PI * 220 * i / sampleRate);
        if (i >= 10000 && i < 10080) s += 2.2 * Math.sin(2 * Math.PI * 4000 * i / sampleRate);
        if (i >= 10100 && i < 10180) s += 1.6 * Math.sin(2 * Math.PI * 5000 * i / sampleRate);
        data[i] = s;
      }
    }

    const ceilingDb = -1;
    const out = applyLookaheadLimiter(buf, dbToLinear(ceilingDb));
    const truePeakDb = findTruePeak(out);
    expect(truePeakDb).toBeLessThanOrEqual(ceilingDb + 0.05);
  });
});

describe('De-harsh (HybridDynamicProcessor)', () => {
  it('reconstructs unity gain accurately when processing is bypassed (exact Hann² OLA)', () => {
    const sine = makeSineBuffer({ freq: 1000, amplitude: 0.5, durationSec: 0.5 });
    const proc = new HybridDynamicProcessor({
      dynamicEqEnabled: false,
      aiArtifactMode: false,
      dryWetMix: 1.0,
      bands: [{ name: 'all', freqLow: 0, freqHigh: 24000, attackMs: 10, releaseMs: 50, thresholdDb: 0, ratio: 1, kneeDb: 0, enabled: false }]
    });

    const out = proc.process(sine);
    const inData = sine.getChannelData(0);
    const outData = out.getChannelData(0);

    let maxErr = 0;
    for (let i = 2048; i < inData.length - 2048; i++) {
      maxErr = Math.max(maxErr, Math.abs(outData[i] - inData[i]));
    }
    expect(maxErr).toBeLessThan(1e-3);
  });

  it('preserves stereo balance via linked detection', () => {
    const sampleRate = 48000;
    const length = sampleRate * 0.5;
    const buf = new TestAudioBuffer({ numberOfChannels: 2, length, sampleRate });
    const L = buf.getChannelData(0);
    const R = buf.getChannelData(1);
    for (let i = 0; i < length; i++) {
      const s = Math.sin(2 * Math.PI * 6000 * i / sampleRate);
      L[i] = 0.8 * s;
      R[i] = 0.4 * s; // exact 2:1 stereo pan
    }

    const proc = HybridDynamicProcessor.createMasteringPreset();
    const out = proc.process(buf);
    const outL = out.getChannelData(0);
    const outR = out.getChannelData(1);

    let energyL = 0;
    let energyR = 0;
    for (let i = 4096; i < length - 4096; i++) {
      energyL += outL[i] * outL[i];
      energyR += outR[i] * outR[i];
    }
    // Energy ratio should stay ~4:1 (2:1 amplitude)
    expect(Math.sqrt(energyL / energyR)).toBeCloseTo(2.0, 2);
  });
});

describe('Add Punch (Multiband Transient) & Canonical Chain', () => {
  it('preserves stereo balance on panned transients', () => {
    const sampleRate = 48000;
    const length = sampleRate * 0.4;
    const buf = new TestAudioBuffer({ numberOfChannels: 2, length, sampleRate });
    const L = buf.getChannelData(0);
    const R = buf.getChannelData(1);
    for (let i = 0; i < length; i++) {
      const env = i >= 4800 ? Math.exp(-(i - 4800) / 1200) : 0;
      const s = env * Math.sin(2 * Math.PI * 1000 * i / sampleRate);
      L[i] = 0.6 * s;
      R[i] = 0.3 * s;
    }

    const out = applyMultibandTransient(buf);
    const outL = out.getChannelData(0);
    const outR = out.getChannelData(1);
    let eL = 0, eR = 0;
    for (let i = 4800; i < 12000; i++) {
      eL += outL[i] * outL[i];
      eR += outR[i] * outR[i];
    }
    expect(Math.sqrt(eL / eR)).toBeCloseTo(2.0, 2);
  });

  it('applies parametric EQ accurately without crashing', () => {
    const bass = makeSineBuffer({ freq: 60, amplitude: 0.2, durationSec: 0.4 });
    const boosted = applyParametricEQ(bass, { eqLow: 6, eqLowMid: 0, eqMid: 0, eqHighMid: 0, eqHigh: 0, cutMud: false });

    const inData = bass.getChannelData(0);
    const outData = boosted.getChannelData(0);
    let inE = 0, outE = 0;
    for (let i = 4800; i < inData.length; i++) {
      inE += inData[i] * inData[i];
      outE += outData[i] * outData[i];
    }
    const gainDb = 10 * Math.log10(outE / inE);
    expect(gainDb).toBeGreaterThan(3.5);
    expect(gainDb).toBeLessThan(6.5);
  });

  it('runs the full mastering chain with AI Fix EQ, hits target LUFS, and respects true peak ceiling', () => {
    const sampleRate = 48000;
    const length = Math.floor(sampleRate * 1.5);
    const buf = new TestAudioBuffer({ numberOfChannels: 2, length, sampleRate });

    // Rich stereo test signal
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const base = 0.15 * Math.sin(2 * Math.PI * 110 * t)
        + 0.12 * Math.sin(2 * Math.PI * 800 * t)
        + 0.08 * Math.sin(2 * Math.PI * 5500 * t);
      buf.getChannelData(0)[i] = base + 0.04 * Math.sin(2 * Math.PI * 1400 * t);
      buf.getChannelData(1)[i] = base - 0.04 * Math.sin(2 * Math.PI * 1400 * t);
    }

    const { buffer: mastered, lufs } = processMasteringChain(buf, {
      inputGain: 0,
      deharsh: true,
      addAir: true,
      tapeWarmth: true,
      addPunch: true,
      cleanLowEnd: true,
      cutMud: true,
      glueCompression: true,
      centerBass: true,
      stereoWidth: 100,
      eqLow: 1,
      eqLowMid: -2,
      eqMid: 1,
      eqHighMid: -1,
      eqHigh: 2,
      normalizeLoudness: true,
      targetLufs: -14,
      truePeakLimit: true,
      truePeakCeiling: -1
    });

    const truePeakDb = findTruePeak(mastered);
    expect(Number.isFinite(lufs)).toBe(true);
    expect(lufs).toBeGreaterThan(-14.6);
    expect(lufs).toBeLessThan(-13.4);
    expect(truePeakDb).toBeLessThanOrEqual(-0.95);
  });

  it('collapses stereo to true mono when stereoWidth is 0', () => {
    const sampleRate = 48000;
    const length = 4800;
    const buf = new TestAudioBuffer({ numberOfChannels: 2, length, sampleRate });
    for (let i = 0; i < length; i++) {
      buf.getChannelData(0)[i] = 0.4 * Math.sin(2 * Math.PI * 440 * i / sampleRate);
      buf.getChannelData(1)[i] = 0.2 * Math.cos(2 * Math.PI * 660 * i / sampleRate);
    }

    const { buffer } = processMasteringChain(buf, {
      stereoWidth: 0,
      centerBass: false,
      normalizeLoudness: false,
      truePeakLimit: false
    });

    const L = buffer.getChannelData(0);
    const R = buffer.getChannelData(1);
    let maxDiff = 0;
    for (let i = 0; i < length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(L[i] - R[i]));
    }
    expect(maxDiff).toBeLessThan(1e-6);
  });

  it('glue compressor reacts to out-of-phase wide stereo signals via linked peak detector', () => {
    const sampleRate = 48000;
    const length = 9600;
    const buf = new TestAudioBuffer({ numberOfChannels: 2, length, sampleRate });
    // Pure anti-phase signal (L = -R): mono sum (L+R)/2 would be 0, peak detector must still compress!
    for (let i = 0; i < length; i++) {
      const s = 0.7 * Math.sin(2 * Math.PI * 440 * i / sampleRate);
      buf.getChannelData(0)[i] = s;
      buf.getChannelData(1)[i] = -s;
    }

    const out = applyGlueCompressor(buf, { threshold: -18, ratio: 3, attack: 0.01, release: 0.1, knee: 10 });
    // Measure steady-state compression in the second half (after 10ms attack settles)
    const inCh = buf.getChannelData(0);
    const outCh = out.getChannelData(0);
    let inRmsSq = 0;
    let outRmsSq = 0;
    for (let i = 4800; i < length; i++) {
      inRmsSq += inCh[i] * inCh[i];
      outRmsSq += outCh[i] * outCh[i];
    }
    const reductionDb = 10 * Math.log10(inRmsSq / outRmsSq);
    expect(reductionDb).toBeGreaterThan(4.0);
  });
});
