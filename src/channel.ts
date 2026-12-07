/**
 * Per-channel residual compression for multi-channel WAV.
 *
 * Splits channels, residual-compresses each mono stream independently
 * (so pure-tone residual gains apply per channel), then stores the
 * channel packs. Restore reconstructs and interleaves.
 *
 * This is the refinement that lets 5–10× mono residual approach
 * 5–7× on multi-channel material.
 */

import { compressBytes, decompressBytes, type Effort } from "./codec.ts";
import { parseWav, splitChannels, joinChannels } from "./wav.ts";

export function compressChannels(data: Uint8Array, effort: Effort = "tight"): Uint8Array | null {
  const wav = parseWav(data);
  if (!wav || wav.bitsPerSample !== 16 || wav.channels < 1) return null;
  const pcm = data.subarray(wav.dataOffset, wav.dataOffset + wav.dataSize);
  const chans = splitChannels(pcm, wav.channels, wav.bitsPerSample);
  const packs: Uint8Array[] = [];
  for (const ch of chans) {
    const c = compressBytes(ch, effort);
    const rec = new Uint8Array(5 + c.packed.length);
    rec[0] = c.method;
    const view = new DataView(rec.buffer);
    view.setUint32(1, c.packed.length, true);
    rec.set(c.packed, 5);
    packs.push(rec);
  }
  // header: channels(1) | bits(1) | dataOffset(4) | dataSize(4) | headerLen(2) | header | packs
  const header = wav.header;
  let total = 1 + 1 + 4 + 4 + 2 + header.length;
  for (const p of packs) total += p.length;
  const out = new Uint8Array(total);
  out[0] = wav.channels;
  out[1] = wav.bitsPerSample;
  const view = new DataView(out.buffer);
  view.setUint32(2, wav.dataOffset, true);
  view.setUint32(6, wav.dataSize, true);
  view.setUint16(10, header.length, true);
  out.set(header, 12);
  let p = 12 + header.length;
  for (const pack of packs) {
    out.set(pack, p);
    p += pack.length;
  }
  return out;
}

export function decompressChannels(packed: Uint8Array): Uint8Array | null {
  if (packed.length < 12) return null;
  const channels = packed[0]!;
  const bits = packed[1]!;
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const dataOffset = view.getUint32(2, true);
  const dataSize = view.getUint32(6, true);
  const hLen = view.getUint16(10, true);
  const header = packed.subarray(12, 12 + hLen);
  let p = 12 + hLen;
  const chans: Uint8Array[] = [];
  for (let c = 0; c < channels; c++) {
    if (p + 5 > packed.length) return null;
    const method = packed[p]!;
    const len = view.getUint32(p + 1, true);
    const body = packed.subarray(p + 5, p + 5 + len);
    const ch = decompressBytes(body, dataSize / channels, method);
    chans.push(ch);
    p += 5 + len;
  }
  const pcm = joinChannels(chans, bits);
  const out = new Uint8Array(header.length + pcm.length);
  out.set(header, 0);
  out.set(pcm, header.length);
  return out;
}
