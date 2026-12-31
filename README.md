# ResZ

Lossless residual quantizer. Pack any file, including WAV, MP3, and MP4, and restore every byte.

ResZ tries a set of reversible residual "seats" on each file, keeps the smallest exact encoding, and stores the file unchanged when no seat is smaller. Opening a `.resz` pack writes the original bytes and file names back, and each file is checked with FNV-1a. The codec is implemented in Rust and compiled to WebAssembly. The TypeScript API calls that module, and falls back to the pure TypeScript codec when WASM is not available. Node 22 or newer. Version 0.3.1.

## How it works

- **Any file type.** The packer has no extension allow-list. The extension is kept as part of the file name.
- **Format-aware front end** (`src/format.ts`). 16-bit PCM WAV has its header peeled so the sample seats see the PCM data. MP3 (sync word) and MP4/ISO BMFF (`ftyp`) have a fixed header peeled. The header is put back on open. Other files are treated as plain byte strings.
- **Stereo front (ShinWav).** For 16-bit stereo WAV, the two channels are split into planes, and integer mid/side is tried. The layout is kept only when the pack is strictly smaller. Decode interleaves it back. There is no separate container.
- **Entropy stage.** The old seat stream is written raw, then raw-deflated (level 9 or 6) when that is smaller. Bit 7 of the method byte marks a coded stream. The 0.3 seats already use an adaptive range coder.
- **Residual-of-residual.** A second and a third seat can be chained on the residual. A stage is kept only when the packed size strictly decreases. Restore applies the inverses in reverse order.
- **Size gate.** A file is never stored larger than the original because of a seat; if nothing shrinks it, it is stored whole. The 0.2 seats stay in the gate, so a pure periodic tone and a long-run binary can still win on those seats.
- **0.3 seats.** Tight packs also try a range-coded residual seat, a 256→32→16 sign-sign LMS cascade for 16-bit samples, a bitwise context mixer, and a 2D MED image seat for 8-bit PGM/PPM. Each of those seats is reversible. Decode uses integer arithmetic in the range coder and the LMS filters.

### Effort

- **Flash** (default) packs the raw seat plus the one residual that scores smaller, and also tries the range seat.
- **Tight** tries every pure seat for inputs up to 1,500,000 bytes, and also tries the flat seat. Above that size it tries a smaller set of the 0.2 seats. Tight also tries the LMS, mixer, and MED seats when the file is in range (LMS up to 8 MB, mixer up to 2 MB, MED when the file is 8-bit P5 or P6).
- **Hybrid** is a separate opt-in mode. It is **LOSSY**. Flash and tight never select it. See Hybrid LOSSY mode below.

Flash and tight are lossless.

## Seats

| Method | Name | What it does |
| --- | --- | --- |
| 0 | stored | Original bytes. Used when no seat is smaller. |
| 1 | direct | Copy-codes repeated runs in the raw bytes. |
| 2 | step | Residual against the previous byte, then copy-codes. |
| 3 | lane | Residual against the byte four back, then copy-codes. |
| 4 | split | 4-byte reversible split (value, pair gap, two intra-pair gaps), then copy-codes. |
| 5 | lag2 | Residual against the byte two back, then copy-codes. |
| 6 | lag8 | Residual against the byte eight back, then copy-codes. |
| 7 | lpc | Fixed 4-tap predictor, then copy-codes. |
| 8 | haar | One-octave reversible Haar. Coarse bytes, then detail. |
| 9 | haar2 | Two-octave Haar. The coarse half is zoomed again. |
| 10 | flat | Per 32-sample choice of PCM step or order-2. Tight only. |
| 11 | pcm1 | Int16 step. First sample stored, then differences. |
| 12 | pcm2 | Int16 lag-2. Per-channel step on interleaved stereo. |
| 13 | pcm4 | Int16 order-2 predictor, `2·prev − prev2`. |
| 14 | range | Adaptive range coder on PCM predictors or byte residuals. |
| 15 | lms | 256→32→16 sign-sign LMS cascade on a first-order predictor, with a cross-channel filter on stereo. Tight only. |
| 16 | mix | Bitwise logistic context mixer: order-0 through order-4, a word model, and a match model. Tight only. |
| 17 | med | 2D MED / LOCO-I predictor on 8-bit PGM or PPM, with a reversible G, R−G, B−G transform on RGB. Tight only. |
| 18 | hybrid | LOSSY hybrid audio. Written only by effort `hybrid`. |

The PCM seats work mod 65536, so their inverses are exact. Seats 14–17 restore every byte.

## Library

```ts
import { packFiles, openPack } from "./src/pack.ts";

const bundle = packFiles(
  [{ name: "tone.wav", data: wavBytes }],
  "tight",
);
const files = openPack(bundle.bytes);
```

`bundle.files` reports, per file, the seat, the stereo front, the packed size, and how many source bytes were seated versus booked. `openPack` throws if the magic, the version, a length, or a checksum does not match. Readers accept pack version 1 (ResZ 0.2.0) and version 2 (ResZ 0.3.0).

### Hybrid LOSSY mode

```ts
const lossy = packFiles([{ name: "track.wav", data: wavBytes }], "hybrid");
const restored = openPack(lossy.bytes); // quantized WAV, not the original samples
```

Hybrid takes a 16-bit PCM WAV, chooses a per-block right shift from a Bark-band mask, and codes the quantized samples with the LMS ladder and the range coder. The restored file is a WAV of the same length and header, with quantized samples. `bundle.files[].lossy` is true.

CLI:

```bash
cargo build --release --manifest-path rust/resz-core/Cargo.toml
./rust/resz-core/target/release/resz pack --tight track.wav -o track.resz
./rust/resz-core/target/release/resz pack --hybrid track.wav -o track.hybrid.resz
./rust/resz-core/target/release/resz open track.resz -d out
```

The TypeScript CLI in `src/cli.ts` still works and uses the same pack path.

`--hybrid` prints a LOSSY warning. SNR, segmental SNR, and Bark-band noise-to-mask ratio (NMR) are objective proxies. They are not a listening test.

### Large files: pre-release packs

A file up to 1 GiB fits in one pack. `packRelease` slices a larger file at 1 GiB and writes each group of slices as its own pack, named `<stem>.000.resz`, `<stem>.001.resz`, and so on. It also records the FNV-1a of the whole source file. `openRelease` opens the packs in order and joins the slices back into the original bytes.

```ts
import { openRelease, packRelease } from "./src/prerelease.ts";

const release = packRelease("pages.tsv", bookBytes, "tight");
const restored = openRelease(release.packs.map((pack) => pack.bytes));
```

## Limits

- 1 GiB per file and 1 GiB of original bytes per pack (`MAX_FILE_BYTES`, `MAX_PACK_BYTES`). The RSZ1 size fields are `uint32`, but the codec holds the file in memory, so the working cap is 1 GiB.
- Up to 24 files per pack (`MAX_FILES`), sharing that 1 GiB.
- File names are stored as the base name only, at most 120 characters. Path separators are stripped.
- Tight tries the mixer only up to 2,000,000 bytes, and the LMS seat only up to 8,000,000 bytes. Larger files still use the 0.2 seats.
- Tight packing still tries the 0.2 seats before the LMS and mixer seats, so encode time is the seat search plus the winning seat.
- Hybrid mode accepts 16-bit PCM WAV, mono or stereo, only.
- A live send moves the pack in 6,000-byte chunks (`src/share.ts`). A larger pack means more chunks on the same channel. The room code only introduces the two browsers; the bytes are not stored on a server.

## Measured results

Results recorded in this repository. Every lossless restore was exact.

0.3.0 comparison, tight pack, Node v24.24.0. `%` is packed bytes divided by original bytes. Comparator sizes are from the tools named in the header, run on the same files. Corpus notes, licenses, and SHA-256 values are in `bench/manifest.json`. Re-run with `npm run bench`.

The TypeScript LMS and MED seats land within a few dozen bytes of the C++ sandbox prototypes once the RSZ1 header is counted. The mixer is a few dozen to a few hundred bytes larger than the C++ prototype, from logistic-table rounding in JavaScript. `live_band.wav` is smaller than the C++ LMS prototype because the packer tries the ShinWav stereo front and then the LMS seat on the winning layout.

### Real audio, lossless

| File | Original | ResZ 0.3 tight | FLAC `-8 -e -p` | WavPack `-hhx3` | xz `-9e` | zstd `-19` | bzip2 `-9` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `classical_allegro.wav` | 3,528,078 | 2,051,883 (58.16%) | 2,122,363 (60.16%) | 2,102,550 (59.59%) | 3,049,432 (86.43%) | 3,236,308 (91.73%) | 3,160,766 (89.59%) |
| `live_band.wav` | 3,528,200 | 1,015,310 (28.78%) | 1,166,961 (33.08%) | 1,215,424 (34.45%) | 1,655,092 (46.91%) | 2,071,592 (58.72%) | 2,033,805 (57.64%) |
| `modern_rock.wav` | 3,528,236 | 2,382,943 (67.54%) | 2,398,241 (67.97%) | 2,376,180 (67.35%) | 3,335,384 (94.53%) | 3,458,577 (98.03%) | 3,440,012 (97.50%) |
| `solo_gavotte.wav` | 1,764,078 | 813,657 (46.12%) | 832,450 (47.19%) | 824,560 (46.74%) | 1,394,824 (79.07%) | 1,590,811 (90.18%) | 1,287,638 (72.99%) |
| `speech_interview.wav` | 3,528,078 | 998,184 (28.29%) | 1,028,434 (29.15%) | 973,232 (27.59%) | 1,996,156 (56.58%) | 2,336,415 (66.22%) | 1,936,092 (54.88%) |

Median packed size versus ResZ 0.2.0 tight on these five files is about 30% smaller. ResZ wins four of five against `flac -8 -e -p`. WavPack is smaller on `modern_rock.wav` and `speech_interview.wav`.

### Speed, tight pack, this host

Times are encode / decode. Rust is the native CLI. WASM is the module loaded by the TypeScript API. TypeScript is the fallback path (`RESZ_FORCE_TS=1`).

| File | Rust native | WASM | TypeScript |
| --- | --- | --- | --- |
| `classical_allegro.wav` (20 s stereo) | 51.0 s / 1.20 s | 69.0 s / 1.57 s | 121.2 s / 3.76 s |
| `solo_gavotte.wav` (20 s mono) | 13.1 s / 0.65 s | 17.1 s / 0.58 s | 29.3 s / 1.66 s |
| `kodim23.ppm` | 21.8 s / 0.06 s | 28.5 s / 0.06 s | 32.2 s / 0.15 s |
| `alice29.txt` | 3.41 s / 0.35 s | 3.72 s / 0.24 s | 4.43 s / 0.60 s |

Rust, WASM, and the TypeScript fallback wrote byte-identical packs for the 20-file comparison corpus.

### Synthetic audio

| File | Original | ResZ 0.3 tight | Seat | FLAC `-8 -e -p` | WavPack `-hhx3` |
| --- | ---: | ---: | --- | ---: | ---: |
| `synth_sine_mono.wav` | 32,044 | 674 (2.10%) | pcm1 | 12,449 (38.85%) | 7,984 (24.92%) |
| `synth_chord_stereo.wav` | 64,044 | 10,194 (15.92%) | lms | 17,123 (26.74%) | 15,694 (24.51%) |
| `synth_mix.wav` | 32,044 | 21,068 (65.75%) | lms | 29,899 (93.31%) | 21,626 (67.49%) |

On the pure sine the 0.2 PCM seat still wins. The size gate keeps that result.

### Hybrid LOSSY audio, margin 24 dB

| File | Hybrid kbps | SNR (dB) | NMR median / p95 (dB) |
| --- | ---: | ---: | --- |
| `classical_allegro.wav` | 450.1 | 53.1 | −25.2 / −15.8 |
| `live_band.wav` | 229.8 | 56.5 | −26.3 / −19.6 |
| `modern_rock.wav` | 493.5 | 53.6 | −26.1 / −9.3 |
| `solo_gavotte.wav` | 182.0 | 61.0 | −14.4 / −9.9 |
| `speech_interview.wav` | 257.1 | 66.8 | −10.7 / −6.3 |

Dense stereo music lands at 450–494 kbps. These SNR and NMR figures are objective proxies, not a listening test.

### Images, lossless raw PPM/PGM

| File | Original | ResZ 0.3 tight | OptiPNG `-o7` | JPEG XL `-d 0 -e 9` | xz `-9e` | zstd `-19` | bzip2 `-9` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `kodim01.ppm` | 1,179,663 | 517,700 (43.89%) | 732,474 (62.09%) | 461,408 (39.11%) | 631,460 (53.53%) | 653,204 (55.37%) | 580,846 (49.24%) |
| `kodim05.ppm` | 1,179,663 | 556,597 (47.18%) | 781,903 (66.28%) | 501,363 (42.50%) | 767,468 (65.06%) | 806,375 (68.35%) | 753,637 (63.89%) |
| `kodim08.ppm` | 1,179,663 | 556,334 (47.16%) | 771,185 (65.37%) | 510,212 (43.25%) | 774,880 (65.69%) | 820,993 (69.59%) | 758,075 (64.26%) |
| `kodim08_gray.pgm` | 393,231 | 262,348 (66.72%) | 269,774 (68.60%) | 247,410 (62.92%) | 300,672 (76.46%) | 344,122 (87.51%) | 312,539 (79.48%) |
| `kodim23.ppm` | 1,179,663 | 443,569 (37.60%) | 556,792 (47.20%) | 383,504 (32.51%) | 629,252 (53.34%) | 688,072 (58.33%) | 631,574 (53.54%) |

ResZ beats OptiPNG on all five images. JPEG XL is smaller on all five. Encode of a 768×512 PPM is about 38 seconds, mostly the 0.2 seat search; the MED seat itself is under a second. Decode is about 0.2 seconds.

### Text and data, lossless

| File | Original | ResZ 0.3 tight | Seat | xz `-9e` | zstd `-19` | bzip2 `-9` |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| `alice29.txt` | 152,089 | 41,101 (27.02%) | mix | 48,528 (31.91%) | 49,215 (32.36%) | 43,202 (28.41%) |
| `fields.c` | 11,150 | 2,733 (24.51%) | mix | 3,032 (27.19%) | 3,019 (27.08%) | 3,039 (27.26%) |
| `kennedy.xls` | 1,029,744 | 60,112 (5.84%) | direct | 51,868 (5.04%) | 69,728 (6.77%) | 130,280 (12.65%) |
| `plrabn12.txt` | 481,861 | 138,411 (28.72%) | mix | 165,456 (34.34%) | 167,442 (34.75%) | 145,577 (30.21%) |
| `ptt5` | 513,216 | 46,365 (9.03%) | mix | 39,860 (7.77%) | 43,447 (8.47%) | 49,759 (9.70%) |
| `server.log` | 889,351 | 54,410 (6.12%) | mix | 76,940 (8.65%) | 79,962 (8.99%) | 55,024 (6.19%) |
| `telemetry.csv` | 1,012,198 | 80,009 (7.90%) | mix | 120,836 (11.94%) | 129,761 (12.82%) | 93,262 (9.21%) |

The mixer wins prose, C source, the novel, the log, and the CSV against xz, zstd, and bzip2. On `kennedy.xls` the 0.2 direct seat still wins inside ResZ, and xz is smaller still. On `ptt5`, xz and zstd are smaller than ResZ.

Earlier check, packed and opened back byte for byte:

| File | What it was | Bytes | Seat | Packed | Ratio |
| --- | --- | ---: | --- | ---: | ---: |
| `tone.wav` | PCM, 16 kHz, 1 second sine | 32,078 | direct | 1,972 | 16.27× |
| `tone.mp3` | LAME MP3 of that WAV | 2,312 | step | 2,027 | 1.14× |
| `clip.mp4` | H.264 + AAC, 160×120, 1 second | 15,276 | direct | 14,619 | 1.04× |
| `notes.txt` | UTF-8 text in the same pack | 24 | stored | 24 | 1.00× |

MP3 and MP4 are already entropy-coded, so they usually stay close to their original size. PCM audio, logs, CSV, JSON, source, PGM/PPM, and other data with repeated or slowly changing bytes shrink more. Measure the file you have; the pack report is the measurement.

## Tests

```bash
npm test
```

```bash
cargo test --manifest-path rust/resz-core/Cargo.toml
npm test
```

`npm test` runs the round-trip, refinement, token, release, sim bench, large-file, 0.3 seat, parity, and fuzz checks. The round-trip test builds its own media files and does not need ffmpeg. `cargo test` opens truncated and flipped packs and requires an error rather than a panic.

## Build

```bash
cargo build --release --manifest-path rust/resz-core/Cargo.toml
bash scripts/build-wasm.sh
```

`scripts/build-wasm.sh` needs a wasi-sdk clang and `wasm-bindgen` 0.2.100. The built `wasm/resz.wasm` and `wasm/resz.js` are in the repository. Set `RESZ_FORCE_TS=1` to use the TypeScript codec.

## Format and file types

- [docs/FORMAT.md](docs/FORMAT.md): RSZ1 pack layout.
- [docs/FILE-TYPES.md](docs/FILE-TYPES.md): file-type notes and what does or does not shrink.
- [CHANGELOG.md](CHANGELOG.md): release notes.

## Layout

```text
rust/resz-core     Rust codec, CLI, and WASM source
wasm/              built WASM module and JS glue
src/codec.ts       TypeScript fallback seat codec
src/rc.ts          integer range coder and residual models
src/seat-a.ts      range seat
src/seat-b.ts      LMS cascade seat
src/seat-c.ts      context-mixer seat
src/seat-d.ts      MED image seat
src/hybrid.ts      LOSSY hybrid audio
src/cli.ts         pack and open
src/format.ts      header peel for WAV PCM, MP3, and MP4
src/wav.ts         WAV parsing and stereo plane split
src/stereo.ts      stereo helpers
src/channel.ts     per-channel residual compression for multi-channel WAV
src/pack.ts        RSZ1 pack and open, limits, pack report
src/prerelease.ts  multi-pack release for files over 1 GiB
src/share.ts       6,000-byte chunking and room codes for a live send
src/kdropz.ts      residual-token interface
test/              round-trip, refinement, token, release, bench, large-file, and 0.3 checks
bench/             comparison script, corpus manifest, and the CSV/log generator
docs/              format and file-type notes
```
