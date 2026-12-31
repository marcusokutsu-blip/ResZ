# Changelog

## 0.3.1 — 2026-12-31

Rust and WASM port of the 0.3.0 codec. The pack format is unchanged: writers still emit version 2, and the mixer uses the same fixed stretch/squash tables as the TypeScript codec.

- Native CLI: `resz pack` and `resz open`, with `--flash`, `--tight`, and `--hybrid`.
- The TypeScript API loads `wasm/resz.wasm` when it can, and keeps the TypeScript codec as a fallback.
- Rust, WASM, and TypeScript packs matched byte for byte on the comparison corpus.
- GitHub Actions runs `cargo test`, the WASM build, and `npm test`.

## 0.3.0 — 2026-12-31

Lossless seats from the sandbox comparison, plus an opt-in LOSSY hybrid mode.

- Pack format version 2. Readers still open version 1 packs from ResZ 0.2.0.
- New reversible seats: range (14), LMS cascade (15), context mixer (16), MED image (17). The size gate still keeps the 0.2 seats when they are smaller.
- Effort `hybrid` writes method 18. It is LOSSY, labeled in the API, CLI, and docs, and is never chosen by flash or tight.
- Coders and the LMS filters use integer arithmetic. The port is pure TypeScript.
- `npm test` covers the new seats, empty and tiny files, version-1 packs, and hybrid bitrate/SNR bounds.
- `npm run bench` rebuilds the comparison corpus from `bench/manifest.json` and reports ResZ against FLAC, WavPack, xz, zstd, bzip2, OptiPNG, and JPEG XL when those tools are installed.

## 0.2.0

- ShinWav stereo front for 16-bit stereo WAV.
- Sample-scale PCM seats.
