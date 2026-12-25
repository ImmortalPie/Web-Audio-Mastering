# DSP Signal Chain Documentation

## Overview

Web Audio Mastering is built around a **single canonical DSP chain** (`web/lib/dsp/chain.js`) shared by both the Web Worker (`web/workers/dsp-worker.js`) and the main-thread fallback (`web/ui/renderer.js`). Preview playback, waveform display, metering, and WAV export all use the exact same full-chain mastered buffer.

## Processing Architecture

The app maintains up to three buffers:

- `originalBuffer`: decoded input audio (DC offset detected and removed on load)
- `cachedRenderBuffer`: full-chain mastered buffer used for FX ON preview, metering, waveform display, and instant WAV export reuse
- `normalizedBuffer`: lazily computed LUFS-normalized copy created only if **Lvl Match** is enabled for FX OFF bypass comparisons

## Playback Routing (FX Toggle)

- **FX ON (Master Preview):** `cachedRenderBuffer` → analyser/meter → output
- **FX OFF (Bypass):**
  - **Lvl Match OFF (default):** `originalBuffer` → analyser/meter → output
  - **Lvl Match ON:** `normalizedBuffer` → analyser/meter → output

## Canonical Full-Chain Order (`web/lib/dsp/chain.js`)

1. **Input Gain** (pre-FX, `-12 dB` to `+12 dB`)
2. **De-harsh** (`dynamic-processor.js`) — optional, default ON
3. **Add Air / Exciter** (`exciter.js`) — optional, default ON
4. **Tape Warmth / Multiband Saturation** (`multiband-saturation.js`) — optional, default ON
5. **Add Punch / Multiband Transient Shaper** (`multiband-transient.js`) — optional, default ON
6. **Final Cleanup Filters** (`final-filters.js`)
   - 30 Hz biquad HPF (12 dB/oct, when **Clean Low End** is ON)
   - 18 kHz 1-pole LPF (6 dB/oct, always)
7. **5-Band Parametric EQ + Cut Mud** (`chain.js` + RBJ biquads in `utils.js`)
   - 80 Hz Low Shelf, 250 Hz Peak (Q=1), 1 kHz Peak (Q=1), 4 kHz Peak (Q=1), 12 kHz High Shelf
   - Default EQ preset: **AI Fix** (`+1 / -2 / +1 / -1 / +2 dB`)
   - **Cut Mud**: 250 Hz Peak, `-3 dB`, Q=1.5 (optional)
8. **Glue Compressor** (`chain.js`) — optional, stereo-linked peak detector, `-18 dB` threshold, `3:1` ratio, `10 dB` soft knee, `20 ms` attack, `250 ms` release
9. **Stereo Processing** (`stereo.js`)
   - M/S Stereo Width (`0%` mono to `200%` wide)
   - **Mono Bass**: high-passes the Side channel below `200 Hz` (default ON)
10. **LUFS Normalization** (`lufs.js`, `normalizer.js`) — exact ITU-R BS.1770-4 stereo-summed integrated loudness, gain-only stage (default ON, `-14 LUFS`)
11. **Mastering Soft Clipper** (`soft-clipper.js`) — when **True Peak Limit** is ON; bit-exact passthrough below `ceiling - 3 dB`, $C^1$-smooth `tanh` peak shaving with zero-phase 2× oversampling around hot peaks
12. **Lookahead True Peak Limiter** (`limiter.js`, `true-peak.js`) — when **True Peak Limit** is ON; time-aligned 4× Catmull-Rom true-peak detection, 3 ms lookahead, transient-aware release, and $C^1$ soft-knee + 4× inter-sample peak guard (default `-1 dBTP`)

## Key DSP Details

- **De-harsh (`dynamic-processor.js`)**: 7-band STFT processor (`fftSize: 2048`, `hopSize: 512`) with frame-rate envelope followers (`sampleRate / hopSize`), stereo-linked bin detection, resonance dynamic EQ, AI artifact weighting (5–12 kHz), and exact per-sample `Hann²` overlap-add normalization.
- **Add Air (`exciter.js`)**: 12 dB/oct Butterworth HPF at `6 kHz`, DC-compensated asymmetric `tanh` harmonic generation (`drive: 1.0`, `bias: 0.15`, `mix: 0.14`), zero-phase 2× oversampling (`[0.25, 0.5, 0.25]`).
- **Tape Warmth (`multiband-saturation.js`)**: 3-band LR4 crossover (`200 Hz` / `4 kHz`) with level-gated bypass envelope (`-24 dB` threshold) so quiet sections stay noise-free.
- **Add Punch (`multiband-transient.js`)**: 3-band LR4 crossover (`200 Hz` / `4 kHz`) with stereo-linked fast/slow envelope detection and fast-attack / smooth-release gain shaping.
- **WAV Export (`web/ui/encoder.js`)**: 16-bit (TPDF or optional first-order noise-shaped dithering) and 24-bit PCM; **Streaming** preset = `44.1 kHz / 16-bit`, **Studio** preset = `48 kHz / 24-bit` (default).

## File Structure

```text
web/
├── app.js                        # Main app controller, playback, cache, export, shortcuts
├── index.html                    # UI markup
├── styles.css                    # Styling
├── components/
│   ├── Fader.js                  # Vertical audio fader component
│   └── theme.js                  # Control theme & drag helpers
├── lib/
│   ├── dsp/
│   │   ├── index.js              # Barrel exports
│   │   ├── chain.js              # Canonical full mastering chain + EQ + Glue Comp
│   │   ├── constants.js          # DSP constants & defaults
│   │   ├── utils.js              # Biquad filters, RBJ EQ coeffs, dB/window/Catmull-Rom helpers
│   │   ├── dc-offset.js          # DC offset detection & removal
│   │   ├── fft.js                # FFT wrapper (fft.js)
│   │   ├── dynamic-processor.js  # 7-band stereo-linked De-harsh + resonance dynamic EQ
│   │   ├── exciter.js            # Zero-phase 2x oversampled high-frequency exciter
│   │   ├── multiband-saturation.js # 3-band LR4 Tape Warmth
│   │   ├── multiband-transient.js  # 3-band stereo-linked transient shaper (Add Punch)
│   │   ├── final-filters.js      # 30 Hz HPF + 18 kHz LPF cleanup
│   │   ├── stereo.js             # M/S Stereo Width & Mono Bass
│   │   ├── lufs.js               # ITU-R BS.1770-4 LUFS measurement
│   │   ├── true-peak.js          # 4x Catmull-Rom true-peak detection
│   │   ├── normalizer.js         # LUFS gain normalization
│   │   ├── soft-clipper.js       # Transparent C1 mastering soft clipper
│   │   ├── limiter.js            # Lookahead true-peak limiter
│   │   └── dsp.test.js           # Vitest DSP regression suite
│   └── presets/
│       ├── index.js
│       └── eq.js                 # EQ & output format presets
├── ui/
│   ├── index.js                  # Barrel exports
│   ├── controls.js               # Faders, presets, settings state
│   ├── encoder.js                # WAV encoding + 16-bit TPDF/noise-shaped dithering
│   ├── encoder.test.js           # Vitest WAV encoder tests
│   ├── meters.js                 # Stereo peak meter
│   ├── renderer.js               # Main-thread fallback + resampling
│   ├── spectrogram.js            # Real-time log-frequency spectrogram
│   ├── transport.js              # Playback state & time helpers
│   └── waveform.js               # WaveSurfer integration
└── workers/
    ├── dsp-worker.js             # Off-main-thread DSP worker (delegates to lib/dsp/)
    └── worker-interface.js       # Promise/progress worker bridge
```
