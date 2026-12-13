# ResZ pack format

Version 1. Little-endian. One pack is a byte string that starts with `RSZ1`.

## Container

| Offset | Size | Field |
| --- | ---: | --- |
| 0 | 4 | Magic `52 53 5A 31` (`RSZ1`) |
| 4 | 1 | Version. Readers accept `1` only. |
| 5 | 1 | Flags. Written as `0`. |
| 6 | 2 | File count, `uint16`. |

Then that many file records, with no padding between them. The pack ends on the last record. Trailing bytes are an error.

## File record

| Field | Size | Notes |
| --- | ---: | --- |
| name length | 2 | `uint16`. At most 180. |
| name | N | UTF-8 base name. |
| original size | 4 | `uint32`. The field can name 4 GiB − 1. Writers and readers enforce the working cap, 1 GiB per file and 1 GiB per pack. |
| checksum | 4 | FNV-1a of the original bytes. |
| method | 1 | Seat in the low 7 bits. Bit 7 set means the packed bytes are raw-deflated. |
| packed length | 4 | `uint32`. |
| packed bytes | M | The seat, raw-deflated when bit 7 is set, or the original bytes when the seat is `0`. |

Restore inflates first when bit 7 is set, then applies the inverse seat, then checks the checksum. A mismatch throws. The reader also checks that the cursor lands on the end of the buffer.

The entropy stage is raw deflate (no zlib header). It is kept only when it is smaller than the raw seat. Short or already-tight seats are stored without it.

## Residuals

All residuals are mod 256, so they are reversible.

- **Step.** `r[0] = b[0]`, `r[i] = b[i] - b[i-1]`.
- **Lane.** The first four bytes are copied. After that, `r[i] = b[i] - b[i-4]`.
- **Split.** Each group of four bytes `(a, b, c, d)` becomes `(a, c-a, b-a, d-c)`. A tail shorter than four bytes is copied.

The inverse adds those differences back.

## Copy codes

After the residual, repeated runs become matches. Literals are what did not seat.

- Opcode `0x00`–`0x7F`: a literal run of length `opcode + 1` (1–128), followed by that many bytes.
- Opcode `0x80`–`0xFE`: a match. Length is `(opcode & 0x7F) + 4` (4–130). Then a `uint16` offset, 1–65535, counting back from the current output.
- Opcode `0xFF`: a long match. The next `uint16` is added to 131 to get the length (up to 65,666, and never past the declared size). Then the same `uint16` offset.

Matches may overlap so a run of one repeated byte is a single copy. The decoder writes matches one byte at a time.

## Checksum

FNV-1a, 32-bit, offset basis `2166136261`, prime `16777619`:

```text
h = 2166136261
for each byte b:
  h = (h xor b) * 16777619   # 32-bit multiply
```

## Send framing

A live handoff is not part of the file format. The pack is split into 6,000-byte chunks, base64-encoded, and sent on a peer channel as `meta`, `chunk`, and `done`. The receiver assembles the bytes and runs `openPack`. A missing chunk is an error. The room code is six characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`.

## Residual-of-residual and format-aware (2026-12-07)

- Method low bits: 0 stored, 1 direct, 2 step, 3 lane, 4 split, 5 lag2, 6 lag8, 7 lpc, 8 haar, 9 haar2, 10 flat, 11 pcm1, 12 pcm2, 13 pcm4.
- Bit 5 (0x20) set means a third residual seat. The inflated body starts with method2, method3, then the third residual seat.
- Bit 6 (0x40) set means residual-of-residual: first byte of the (inflated) body is method2, remainder is the second residual seat. Not combined with flat.
- Bit 7 remains entropy (raw deflate).
- Bit 4 (0x10), at the pack layer only, marks a format prefix: uint16 header length, header bytes, then the residual pack. WAV PCM peels its header here so the sample seats see the data chunk. MP3 and MP4 peel a fixed header the same way. Bit 15 of that header length, when set, is not part of the length. The next byte is the ShinWav stereo front: `1` planar channels, `2` integer mid/side then planar. Unset bit 15 is the old prefix, interleaved samples, still accepted. The front is written only when it strictly shrinks a 16-bit stereo WAV.
- Flat (method 10) layout after inflate: uint32 block count, one choice bit per 32 int16 samples (packed into bytes), then the copy-coded residual. Bit 1 selects the order-2 sample predictor. Bit 0 keeps the one-sample step. The choice is kept only inside a tight pack, and only when the whole seat is smaller.
- pcm1 / pcm2 / pcm4 are int16 predictors (step, lag-2, order-2). pcm2 is the per-channel step when samples are interleaved stereo. All are mod 65536, so the inverse is exact.
- haar / haar2 are reversible byte Haar seats. Coarse samples lead, detail follows. haar2 zooms the coarse half once more.
