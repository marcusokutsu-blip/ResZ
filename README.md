# ResZ

Lossless residual quantizer. Pack any file, including WAV, MP3, and MP4, and restore every byte.

ResZ tries a set of reversible residual "seats" on each file, keeps the smallest exact encoding, and stores the file unchanged when no seat is smaller. Opening a `.resz` pack writes the original bytes and file names back, and each file is checked with FNV-1a. TypeScript, run directly on Node 22 or newer. Version 0.2.0.

## How it works

- **Any file type.** The packer has no extension allow-list. The extension is kept as part of the file name.
- **Format-aware front end** (`src/format.ts`). 16-bit PCM WAV has its header peeled so the sample seats see the PCM data. MP3 (sync word) and MP4/ISO BMFF (`ftyp`) have a fixed header peeled. The header is put back on open. Other files are treated as plain byte strings.
- **Stereo front (ShinWav).** For 16-bit stereo WAV, the two channels are split into planes, and integer mid/side is tried. The layout is kept only when the pack is strictly smaller. Decode interleaves it back. There is no separate container.
- **Entropy stage.** The seat stream is written raw, then raw-deflated (level 9 or 6) when that is smaller. Bit 7 of the method byte marks a coded stream.
- **Residual-of-residual.** A second and a third seat can be chained on the residual. A stage is kept only when the packed size strictly decreases. Restore applies the inverses in reverse order.
- **Size gate.** A file is never stored larger than the original because of a seat; if nothing shrinks it, it is stored whole.

### Effort

- **Flash** (default) packs the raw seat plus the one residual that scores smaller.
- **Tight** tries every pure seat for inputs up to 1,500,000 bytes, and also tries the flat seat. Above that size it tries a smaller set of seats.

Both are lossless.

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

The PCM seats work mod 65536, so their inverses are exact.

## Library

```ts
import { packFiles, openPack } from "./src/pack.ts";

const bundle = packFiles(
  [{ name: "tone.wav", data: wavBytes }],
  "tight",
);
const files = openPack(bundle.bytes);
```

`bundle.files` reports, per file, the seat, the stereo front, the packed size, and how many source bytes were seated versus booked. `openPack` throws if the magic, the version, a length, or a checksum does not match.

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
- A live send moves the pack in 6,000-byte chunks (`src/share.ts`). A larger pack means more chunks on the same channel. The room code only introduces the two browsers; the bytes are not stored on a server.

## Measured results

Results recorded in this repository. Every restore was exact.

Earlier check, packed and opened back byte for byte:

| File | What it was | Bytes | Seat | Packed | Ratio |
| --- | --- | ---: | --- | ---: | ---: |
| `tone.wav` | PCM, 16 kHz, 1 second sine | 32,078 | direct | 1,972 | 16.27× |
| `tone.mp3` | LAME MP3 of that WAV | 2,312 | step | 2,027 | 1.14× |
| `clip.mp4` | H.264 + AAC, 160×120, 1 second | 15,276 | direct | 14,619 | 1.04× |
| `notes.txt` | UTF-8 text in the same pack | 24 | stored | 24 | 1.00× |

Entropy stage, on a 64 KB JSON of repeating records: the raw seats were 4,833 bytes, and coding them gave 1,037 bytes, against 2,877 bytes for deflate-9 on the JSON itself.

Sim bench (2026-12-12, v0.2.0). 1 second at 16 kHz, tight pack. `% left` is pack bytes divided by original bytes.

| Signal | Front | Seat | % left | Ratio |
| --- | --- | --- | ---: | ---: |
| Pure 220 Hz sine | none | pcm1 | 2% | 48.04× |
| Enveloped chord | none | pcm1 | 33% | 3.06× |
| Stereo two-tone, slow envelope | planar | pcm1 | 22% | 4.53× |
| Same sine on both channels | planar | pcm1 | 1% | 95.59× |
| 440 Hz against 442 Hz | none | pcm1 | 21% | 4.86× |
| Bass, chord, and noise | none | pcm1 | 30% | 3.32× |
| Repeating JSON records | none | direct | 2% | 52.75× |

Interleaved stereo, without the stereo front, left 47% of the two-tone file and 2% of the identical-channel file. The planar split cut those to 22% and 1%.

Real ffmpeg files, tight pack:

| File | What it was | % left | Ratio | Front |
| --- | --- | ---: | ---: | --- |
| `tone.wav` | 16 kHz sine, 1 second | 2% | 54.93× | none |
| `tone.mp3` | LAME of that sine | 35% | 2.82× | none |
| `noise.mp3` | 2 seconds of white noise, 192 kbps | 98% | 1.02× | none |
| `clip.mp4` | 1 second H.264 + AAC | 93% | 1.07× | none |
| `echo.wav` | 44.1 kHz sine with a delay | 4% | 22.69× | none |

MP3 and MP4 are already entropy-coded, so they usually stay close to their original size. PCM audio, logs, CSV, JSON, source, and other data with repeated or slowly changing bytes shrink more. Measure the file you have; the pack report is the measurement.

## Tests

```bash
npm test
```

`npm test` runs six scripts: a round trip of a generated WAV, MP3, MP4, and text file in one pack (flash and tight), refinement checks, a residual-token round trip, multi-pack release checks, the sim bench, and a large-file check. The round-trip test builds its own media files and does not need ffmpeg.

## Format and file types

- [docs/FORMAT.md](docs/FORMAT.md): RSZ1 pack layout.
- [docs/FILE-TYPES.md](docs/FILE-TYPES.md): file-type notes and what does or does not shrink.

## Layout

```text
src/codec.ts       seat codec: residuals, copy-coding, entropy stage, dual-inverse chain
src/format.ts      header peel for WAV PCM, MP3, and MP4
src/wav.ts         WAV parsing and stereo plane split
src/stereo.ts      stereo helpers
src/channel.ts     per-channel residual compression for multi-channel WAV
src/pack.ts        RSZ1 pack and open, limits, pack report
src/prerelease.ts  multi-pack release for files over 1 GiB
src/share.ts       6,000-byte chunking and room codes for a live send
src/kdropz.ts      residual-token interface
test/              round-trip, refinement, token, release, bench, and large-file checks
docs/              format and file-type notes
```
