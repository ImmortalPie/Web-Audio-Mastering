# Web Audio Mastering

A standalone web app for mastering AI-generated music (Suno, Udio, etc.) or any other audio to streaming-ready quality.

**Upstream Source:** https://github.com/entrepeneur4lyf/Web-Audio-Mastering

Brought to you by *stonedoubt* ![stonedoubt studio](web/logo-icon.png) *studio*

![Web Audio Mastering](screenshot.png)

## Features

### Playback & Analysis
- **FX A/B (On/Off)** - Instant before/after comparison, with optional **Level Match** for fair loudness comparisons
- **Waveform + Scrub** - Click-to-seek waveform and scrubber for fast navigation
- **Spectrogram (Live)** - Real-time frequency heatmap (great for spotting harsh bands, resonances, and sub build-up while you tweak)
- **Full-chain Metering** - Real-time stereo peak metering (FX ON reflects the mastering chain, including the final limiter ceiling)
- **DC Offset Detection** - Detects and removes DC offset on load (badge shown when cleanup was applied)

### Loudness & Dynamics
- **Input Gain** - Adjust input level before processing (-12dB to +12dB)
- **Loudness Normalization** - Automatically adjusts to Spotify's -14 LUFS standard
- **Soft Clipper (Pre-Limiter)** - Adds punch and headroom when pushing loud masters (common mastering trick)
- **True Peak Limiting** - Prevents clipping with adjustable ceiling (-3dB to 0dB)
- **Glue Compression** - Light compression to glue the mix together and add punch
- **De-harsh** - Hybrid dynamics + dynamic EQ to tame harshness and resonances in AI audio

### EQ & Tonal
- **5-Band Parametric EQ** - Fine-tune frequencies (80Hz, 250Hz, 1kHz, 4kHz, 12kHz)
- **EQ Presets** - Flat, Vocal Boost, Bass Boost, Bright, Warm, AI Fix
- **Cut Mud** - Reduce muddy frequencies around 250Hz
- **Add Air** - Sparkle and brightness with 12kHz high shelf boost

### Low End
- **Clean Low End** - Removes sub-bass rumble below 30Hz

### Stereo
- **Stereo Width** - Adjustable stereo image (0% mono to 200% extra wide) with real-time preview
- **Mono Bass** - Narrows bass below ~200Hz for better club/speaker mono compatibility

### Output
- **Output Presets** - Quick-switch sample rate/bit depth (48kHz/24-bit recommended)
- **High-Quality WAV Export** - Lossless output with all processing applied (master preview matches export)
- **Batch Folder Mastering** - Pick a local folder of audio files, optionally apply default settings (`AI Fix` EQ + `Studio` 48kHz/24-bit), and export all mastered WAVs to a chosen output folder (or browser downloads)

See [DSP-SIGNAL-CHAIN.md](DSP-SIGNAL-CHAIN.md) for more details on the DSP signal chain.

## What Changed in This Fork

### New Features & Architecture
- **Standalone Web App:** Removed Electron desktop dependencies and build targets so the app runs purely as a lightweight static web app.
- **Batch Folder Mastering:** Added local folder batch processing ([web/ui/batch.js](web/ui/batch.js)) to master multiple audio files in one pass, with optional `AI Fix` EQ + `Studio` (48kHz/24-bit) defaults and export to a chosen output folder or browser downloads.
- **Shared DSP Chain & Tests:** Extracted a single canonical DSP signal chain ([web/lib/dsp/chain.js](web/lib/dsp/chain.js)) and added Vitest unit tests ([web/lib/dsp/dsp.test.js](web/lib/dsp/dsp.test.js)).

### Fixes
- **Preview / Export Parity:** Unified the Web Worker and main-thread fallback onto [web/lib/dsp/chain.js](web/lib/dsp/chain.js) so preview, metering, and WAV export stay consistent.
- **Controls & Slider Parsing:** Fixed `targetLufs` to parse decimals (`parseFloat`) instead of integers, and fixed `stereoWidth` so `0%` (mono) is preserved instead of falling back to `100%` ([web/ui/controls.js](web/ui/controls.js)).
- **Spectrogram Performance:** Removed the redundant `spectrogramBuffer` allocation and scrolled `ImageData` directly in [web/ui/spectrogram.js](web/ui/spectrogram.js).
- **DSP & UI Cleanup:** Removed the unused `Auto Level` toggle and legacy DSP modules (`dynamic-leveler.js`, `multiband.js`, `saturation.js`, `transient.js`), and aligned default presets (`AI Fix` EQ + `Studio` 48kHz/24-bit).
- **Static Hosting Build:** Updated [vite.config.js](vite.config.js) to use relative asset paths (`./`) for any static host or subpath and keep the Vite cache in root `node_modules/.vite`.

## Usage

1. Drag & drop an audio file (MP3, WAV, FLAC, AAC, M4A)
2. Preview with the built-in player
3. Adjust EQ and mastering settings
4. Toggle FX bypass to compare before/after
5. Click "Export Mastered WAV"

## Building from Source

```bash
# Install dependencies
npm install

# Run in development
npm run dev

# Build static web output (dist/)
npm run build

# Preview the production build locally
npm run preview

# Run DSP unit tests
npm test
```
## Tech Stack

- Vite 7 (build system)
- Web Audio API (preview and export processing)
- Pure JavaScript LUFS measurement (ITU-R BS.1770-4)
- WaveSurfer.js (waveform visualization)
- Vitest (unit testing)

## License

ISC

---

## Acknowledgements

This project is based on [Web-Audio-Mastering](https://github.com/entrepeneur4lyf/Web-Audio-Mastering) (and originally [Suno-Song-Remaster](https://github.com/SUP3RMASS1VE/Suno-Song-Remaster) by SUP3RMASS1VE), licensed under the ISC License.

```
ISC License

Copyright (c) SUP3RMASS1VE

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.
```

---

*Note: Built with AI assistance.*
