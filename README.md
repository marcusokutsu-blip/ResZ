# ResZ

Lossless residual quantizer. Drop any file, seat what repeats, book the rest, and restore every byte.

ResZ is format-aware for MP3 and MP4: it residualizes the payload after fixed-header accounting and restores the original bytes exactly. Other files remain pure byte strings. The extension is kept. Opening a `.resz` pack writes the original bytes back, checked with FNV-1a.

## What was confirmed

The pack input accepts every file type. There is no extension allow-list. These were packed and opened back, byte for byte:

| File | What it was | Bytes | Seat | Packed | Ratio | Exact |
| --- | --- | ---: | --- | ---: | ---: | --- |
| `tone.wav` | PCM, 16 kHz, 1 second sine | 32,078 | direct | 1,972 | 16.27× | yes |
| `tone.mp3` | LAME MP3 of that WAV | 2,312 | step | 2,027 | 1.14× | yes |
| `clip.mp4` | H.264 + AAC, 160×120, 1 second | 15,276 | direct | 14,619 | 1.04× | yes |
| `notes.txt` | UTF-8 text in the same pack | 24 | stored | 24 | 1.00× | yes |

Names came back unchanged: `tone.wav`, `tone.mp3`, `clip.mp4`.

MP3 and MP4 are already compressed, so the gain is small. That is expected. A quiet or tonal WAV, a log, or any other raw capture shrinks when the bytes repeat. Random bytes and zip-like files are stored whole instead of being expanded. Either way the restore is exact.

`npm test` rebuilds a WAV, an MPEG frame tagged `.mp3`, and an ISO BMFF `.mp4`, packs them together, and checks the bytes and the names.

## Entropy stage

The seats are written raw, then raw-deflated when that is smaller. Bit 7 of the method byte marks a coded seat stream. Restore inflates, then applies the inverse seat.

On a 64 KB JSON of repeating records the raw seats were 4,833 bytes. Coding them lands at 1,037, against 2,877 for deflate-9 on the JSON itself. The seats were already there. The writing was the gap.

## Limits

- 1 GiB per file, and 1 GiB of original bytes in one pack (`MAX_FILE_BYTES`, `MAX_PACK_BYTES`). The RSZ1 size fields are `uint32`, so the record can name up to 4 GiB − 1. The codec keeps the file in memory (about three copies during a pack-and-check), so the working cap stops at 1 GiB.
- 24 files in one pack (`MAX_FILES`), sharing that 1 GiB.
- File names are the base name only, at most 120 characters. Path separators are stripped.
- A live send moves the pack in 6,000-byte chunks. A larger pack is more chunks, not a different channel. The room code only introduces the two browsers. The bytes are not stored on a server.

## Seats

Each file is tried as one of these, and the smallest exact encoding wins. The entropy stage runs after the seat is chosen.

| Method | Name | What it does |
| --- | --- | --- |
| 0 | stored | Original bytes. Used when a seat would not be smaller. |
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

**Flash** packs the raw seat plus the one residual that looks smaller. **Tight** tries every seat. Both are lossless.

## Library

```ts
import { packFiles, openPack } from "./src/pack.ts";

const bundle = packFiles(
  [{ name: "tone.wav", data: wavBytes }],
  "tight",
);
const files = openPack(bundle.bytes);
```

`bundle.files` reports the seat, the packed size, and how many source bytes were seated versus booked. `openPack` throws if the magic, the length, or the checksum does not match.

## Pack layout

See [docs/FORMAT.md](docs/FORMAT.md). File-type notes are in [docs/FILE-TYPES.md](docs/FILE-TYPES.md).

## Run the check

Node 22 or newer:

```bash
npm test
```

## Stronger residual compressor (2026-12-07)

- Lag-2 residual seat added (method 5).
- Residual-of-residual candidates expanded; size gate unchanged.
- Format-aware front-end (`src/format.ts`) for MP3 sync and MP4 ftyp: reversible header accounting before residual seats.
- WAV PCM peels its header before the sample seats (pcm1, pcm2, pcm4, flat). The header is restored on open.
- Flatten-and-amplify (method 10, tight only): each 32-sample block takes the order-2 predictor only when that residual is strictly smaller. Otherwise the block stays on the one-sample step. Φ_floor stays 0.012. The reported reconstructible fraction is the share of residual bytes inside that floor. Restore stays exact.
- Dual-inverse chain is exact through a third seat. A stage is kept only when the packed size decreases. The old stage-3 path applied the third inverse without having applied the second residual; that is fixed.

Compression remains lossless. The residual stream is the compressor; dual inverse is recovery. Size gate refuses expansion.

## Sim bench (2026-12-12, v0.2.0)

1 second at 16 kHz, exact restore, tight pack. `% left` is pack bytes / original bytes. The front column is the ShinWav stereo split, kept only when it is strictly smaller than interleaved PCM.

| Signal | Front | Seat | % left | Ratio |
| --- | --- | --- | ---: | ---: |
| Pure 220 Hz sine | none | pcm1 | 2% | 48.04× |
| Enveloped chord | none | pcm1 | 33% | 3.06× |
| Stereo two-tone, slow envelope | planar | pcm1 | 22% | 4.53× |
| Same sine on both channels | planar | pcm1 | 1% | 95.59× |
| 440 Hz against 442 Hz | none | pcm1 | 21% | 4.86× |
| Bass, chord, and noise | none | pcm1 | 30% | 3.32× |
| Repeating JSON records | none | direct | 2% | 52.75× |

Interleaved stereo, without the new front, left 47% of the two-tone file and 2% of the identical-channel file. Planar split cut those to 22% and 1%. That is the gain. It is stereo PCM whose channels each look like a tone. It is not a smaller MP3.

Real ffmpeg files, tight pack, exact restore:

| File | What it was | % left | Ratio | Front |
| --- | --- | ---: | ---: | --- |
| `tone.wav` | 16 kHz sine, 1 second | 2% | 54.93× | none |
| `tone.mp3` | LAME of that sine | 35% | 2.82× | none |
| `noise.mp3` | 2 seconds of white noise, 192 kbps | 98% | 1.02× | none |
| `clip.mp4` | 1 second H.264 + AAC | 93% | 1.07× | none |
| `echo.wav` | 44.1 kHz sine with a delay | 4% | 22.69× | none |

Already-packed audio and video stay near the original size. A sine's MP3 still has some leftover structure. A noise MP3 does not.

## ShinWav folded in (v0.2.0)

The private ShinWav lab is retired into this version. What came over is the reversible stereo front: split the two channels into planes, and try integer mid/side, then keep that layout only when the pack is strictly smaller. Decode interleaves it back. There is no second container and no `.wavs` file.

What did not come over, because the lab measured it and it did not shrink a mix: a 10-band split, short pulses, a shared Klein choice taken from the past block, a noise gate, and an Opus file plus an exact correction. Those made the file larger or left it the same. Opus at 128 kbps is still the small near-transparent file, and it is lossy. ResZ stays exact.

The `$140` plugin pitch is not part of ResZ. This repository is the compressor.

## Pre-release

A book that fits in 1 GiB is one file in one pack. `pages.tsv` is about 805 MB, so the pre-release of that book is one pack. A book past 1 GiB is sliced at 1 GiB by `packRelease`. Each slice is its own pack, because a pack holds 1 GiB of original bytes. Up to 24 smaller files can share a pack when they sum to that 1 GiB. Opening the packs in order writes the original bytes back and checks the FNV-1a of the whole file. The live send is still 6,000-byte chunks, so a larger pack is more chunks on the same channel.

```ts
import { openRelease, packRelease } from "./src/prerelease.ts";

const release = packRelease("pages.tsv", bookBytes, "tight");
const restored = openRelease(release.packs.map((pack) => pack.bytes));
```

