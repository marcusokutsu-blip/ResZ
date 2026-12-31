/**
 * ResZ seat codec. Lossless.
 *
 * Each byte is seated against a partner. Repeated seats become short copy
 * codes. Whatever does not seat is booked as literals. The inverse restores
 * every byte. Already-tight input is stored as-is. The seat stream is
 * raw-deflated when that is smaller.
 *
 * Scale seats (SIPR residual-quantization cable):
 * - haar / haar2: reversible zoom-out. Coarse samples stay, detail is the
 *   booked residual of residual.
 * - pcm1 / pcm2 / pcm4: sample-domain dual inverse. pcm2 is the per-channel
 *   step on interleaved stereo. pcm4 is the order-2 predictor.
 * - flat: per-block choice between pcm1 and pcm4. The bit is the
 *   flatten-and-amplify key: order-2 only when it strictly lowers the
 *   residual (headroom), otherwise the block stays on the short step.
 * Phi floor is 0.012 of full scale. Reconstructible fraction is the share
 * of residual bytes inside that floor. Restore stays exact either way.
 *
 * Dual-inverse residual-of-residual: a second and third pure seat are kept
 * only when the packed size strictly decreases. Restore applies the inverses
 * in reverse order.
 */

import { deflateRawSync, inflateRawSync } from "node:zlib";
import { decodeSeatA, encodeSeatA } from "./seat-a.ts";
import { decodeSeatB, encodeSeatB } from "./seat-b.ts";
import { decodeSeatC, encodeSeatC } from "./seat-c.ts";
import { decodeSeatD, encodeSeatD } from "./seat-d.ts";

export type Effort = "flash" | "tight";

export type MethodName =
  | "stored"
  | "direct"
  | "step"
  | "lane"
  | "split"
  | "lag2"
  | "lag8"
  | "lpc"
  | "haar"
  | "haar2"
  | "flat"
  | "pcm1"
  | "pcm2"
  | "pcm4"
  | "range"
  | "lms"
  | "mix"
  | "med"
  | "hybrid";

export type Compressed = {
  method: number;
  methodName: MethodName;
  packed: Uint8Array;
  /** Source bytes covered by a copy seat. */
  seated: number;
  /** Source bytes booked as literals. */
  booked: number;
  /** Second-stage method if residual-of-residual was used (0 = none). */
  method2?: number;
  /** Fraction of residual bytes inside Φ_floor (0.012 of full scale). */
  reconstructible: number;
  /** Mean absolute residual byte, divided by 128. */
  phiInt: number;
};

const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_LEN = 65539;
const ENTROPY = 0x80;
const STAGE2 = 0x40; // bit 6 marks residual-of-residual
const STAGE3 = 0x20; // bit 5 marks a third residual seat
// Copy offsets are uint16, so a match never reaches further than 65535.
// The chain only has to remember that window. A full Int32Array(n) made
// a large file cost 4 extra bytes of RAM per source byte.
const WINDOW = 65536;
const PHI_FLOOR = 0.012 * 128;
const FLAT_BLOCK = 32;

const METHOD_NAME: MethodName[] = [
  "stored",
  "direct",
  "step",
  "lane",
  "split",
  "lag2",
  "lag8",
  "lpc",
  "haar",
  "haar2",
  "flat",
  "pcm1",
  "pcm2",
  "pcm4",
  "range",
  "lms",
  "mix",
  "med",
  "hybrid",
];

const PURE_METHODS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13];

export const METHOD_RANGE = 14;
export const METHOD_LMS = 15;
export const METHOD_MIX = 16;
export const METHOD_MED = 17;
export const METHOD_HYBRID = 18;

/** Seat id with entropy/stage flags stripped. New seats use ids 14–18. */
export function seatId(method: number): number {
  const low = method & 0x7f;
  if (low >= 14 && low <= 18) return low;
  return method & 0x0f;
}

export function methodName(method: number): MethodName {
  return METHOD_NAME[seatId(method)] ?? "stored";
}

class Writer {
  private buf: Uint8Array;
  private n = 0;

  constructor(hint: number) {
    this.buf = new Uint8Array(Math.max(64, hint));
  }

  private need(extra: number) {
    if (this.n + extra <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.n + extra) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.n));
    this.buf = next;
  }

  u8(v: number) {
    this.need(1);
    this.buf[this.n++] = v & 255;
  }

  u16(v: number) {
    this.need(2);
    this.buf[this.n++] = v & 255;
    this.buf[this.n++] = (v >>> 8) & 255;
  }

  bytes(src: Uint8Array, off: number, len: number) {
    this.need(len);
    this.buf.set(src.subarray(off, off + len), this.n);
    this.n += len;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.n);
  }
}

function hashAt(src: Uint8Array, i: number): number {
  return (src[i]! * 257 + src[i + 1]! * 8191 + src[i + 2]!) & (HASH_SIZE - 1);
}

function lzCompress(
  src: Uint8Array,
  effort: Effort,
): { packed: Uint8Array; seated: number; booked: number } {
  const n = src.length;
  if (n === 0) return { packed: new Uint8Array(0), seated: 0, booked: 0 };

  const head = new Int32Array(HASH_SIZE);
  head.fill(-1);
  const chain = effort === "tight" ? new Int32Array(WINDOW).fill(-1) : null;
  const depth = effort === "tight" ? 16 : 1;
  const w = new Writer(n + (n >> 7) + 32);

  let pos = 0;
  let litStart = 0;
  let seated = 0;
  let booked = 0;

  const insert = (i: number): number => {
    if (i + 3 >= n) return -1;
    const h = hashAt(src, i);
    const prev = head[h]!;
    head[h] = i;
    if (chain) chain[i & (WINDOW - 1)] = prev;
    return prev;
  };

  const flush = (from: number, to: number) => {
    let off = from;
    while (off < to) {
      const len = Math.min(128, to - off);
      w.u8(len - 1);
      w.bytes(src, off, len);
      off += len;
    }
    booked += to - from;
  };

  while (pos < n) {
    let bestLen = 0;
    let bestOff = 0;
    if (pos + MIN_MATCH_ROOM <= n) {
      let cand = insert(pos);
      let guard = depth;
      const maxLen = Math.min(MAX_LEN, n - pos);
      while (cand >= 0 && guard-- > 0) {
        const off = pos - cand;
        if (off <= 0 || off > 65535) break;
        let len = 0;
        while (len < maxLen && src[cand + len] === src[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestOff = off;
          if (bestLen === maxLen || (effort === "flash" && bestLen >= 64)) break;
        }
        if (!chain) break;
        cand = chain[cand & (WINDOW - 1)]!;
      }
    }

    if (bestLen >= 4) {
      if (pos > litStart) flush(litStart, pos);
      const extra = bestLen - 4;
      if (extra < 127) w.u8(0x80 | extra);
      else {
        w.u8(0x80 | 127);
        w.u16(extra - 127);
      }
      w.u16(bestOff);
      seated += bestLen;
      if (effort === "tight") {
        const end = pos + bestLen;
        for (let k = pos + 1; k < end; k++) insert(k);
      }
      pos += bestLen;
      litStart = pos;
    } else {
      pos++;
      if (pos - litStart === 128) {
        flush(litStart, pos);
        litStart = pos;
      }
    }
  }
  if (pos > litStart) flush(litStart, pos);
  return { packed: w.finish(), seated, booked };
}

const MIN_MATCH_ROOM = 4;

export function lzExpand(packed: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let o = 0;
  let i = 0;
  while (o < size) {
    if (i >= packed.length) throw new Error("ResZ pack is truncated.");
    const op = packed[i++]!;
    if (op < 0x80) {
      const len = op + 1;
      if (o + len > size || i + len > packed.length) throw new Error("ResZ literal is out of range.");
      out.set(packed.subarray(i, i + len), o);
      i += len;
      o += len;
    } else {
      let len = (op & 0x7f) + 4;
      if ((op & 0x7f) === 127) {
        if (i + 2 > packed.length) throw new Error("ResZ pack is truncated.");
        len += packed[i]! | (packed[i + 1]! << 8);
        i += 2;
      }
      if (i + 2 > packed.length) throw new Error("ResZ pack is truncated.");
      const off = packed[i]! | (packed[i + 1]! << 8);
      i += 2;
      if (off === 0 || off > o || o + len > size) throw new Error("ResZ match is out of range.");
      for (let k = 0; k < len; k++) out[o + k] = out[o - off + k]!;
      o += len;
    }
  }
  if (i !== packed.length) throw new Error("ResZ pack has trailing bytes.");
  return out;
}

function stepForward(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  if (src.length === 0) return o;
  o[0] = src[0]!;
  for (let i = 1; i < src.length; i++) o[i] = (src[i]! - src[i - 1]!) & 255;
  return o;
}

function stepBack(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  if (src.length === 0) return o;
  o[0] = src[0]!;
  for (let i = 1; i < src.length; i++) o[i] = (o[i - 1]! + src[i]!) & 255;
  return o;
}

function laneForward(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    o[i] = i < 4 ? src[i]! : (src[i]! - src[i - 4]!) & 255;
  }
  return o;
}

function laneBack(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    o[i] = i < 4 ? src[i]! : (src[i]! + o[i - 4]!) & 255;
  }
  return o;
}

/** 4-vector split: value, pair gap, and the two intra-pair gaps. Reversible mod 256. */
function splitForward(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  let i = 0;
  const n = src.length - (src.length % 4);
  for (; i < n; i += 4) {
    const a = src[i]!;
    const b = src[i + 1]!;
    const c = src[i + 2]!;
    const d = src[i + 3]!;
    o[i] = a;
    o[i + 1] = (c - a) & 255;
    o[i + 2] = (b - a) & 255;
    o[i + 3] = (d - c) & 255;
  }
  for (; i < src.length; i++) o[i] = src[i]!;
  return o;
}

function splitBack(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  let i = 0;
  const n = src.length - (src.length % 4);
  for (; i < n; i += 4) {
    const a = src[i]!;
    const c = (a + src[i + 1]!) & 255;
    const b = (a + src[i + 2]!) & 255;
    const d = (c + src[i + 3]!) & 255;
    o[i] = a;
    o[i + 1] = b;
    o[i + 2] = c;
    o[i + 3] = d;
  }
  for (; i < src.length; i++) o[i] = src[i]!;
  return o;
}

function lag2Forward(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  if (src.length === 0) return o;
  o[0] = src[0]!;
  if (src.length > 1) o[1] = (src[1]! - src[0]!) & 255;
  for (let i = 2; i < src.length; i++) o[i] = (src[i]! - src[i - 2]!) & 255;
  return o;
}

function lag2Back(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  if (src.length === 0) return o;
  o[0] = src[0]!;
  if (src.length > 1) o[1] = (src[1]! + o[0]!) & 255;
  for (let i = 2; i < src.length; i++) o[i] = (src[i]! + o[i - 2]!) & 255;
  return o;
}

function lag8Forward(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    o[i] = i < 8 ? src[i]! : (src[i]! - src[i - 8]!) & 255;
  }
  return o;
}

function lag8Back(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    o[i] = i < 8 ? src[i]! : (src[i]! + o[i - 8]!) & 255;
  }
  return o;
}

function lpcForward(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  const coeffs = [154, 51, 26, 13]; // fixed approx 0.6,0.2,0.1,0.05 * 256
  for (let i = 0; i < src.length; i++) {
    if (i < 4) {
      o[i] = src[i]!;
      continue;
    }
    let pred = 0;
    for (let k = 0; k < 4; k++) pred += (coeffs[k]! * src[i - 1 - k]!) >> 8;
    o[i] = (src[i]! - pred) & 255;
  }
  return o;
}

function lpcBack(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  const coeffs = [154, 51, 26, 13];
  for (let i = 0; i < src.length; i++) {
    if (i < 4) {
      o[i] = src[i]!;
      continue;
    }
    let pred = 0;
    for (let k = 0; k < 4; k++) pred += (coeffs[k]! * o[i - 1 - k]!) >> 8;
    o[i] = (src[i]! + pred) & 255;
  }
  return o;
}

/** One-octave reversible Haar. Coarse samples, then detail bytes. */
function haarForward(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  const n = src.length & ~1;
  const half = n >> 1;
  for (let i = 0; i < half; i++) {
    const a = src[i * 2]!;
    const b = src[i * 2 + 1]!;
    o[i] = a;
    o[half + i] = (b - a) & 255;
  }
  if (n < src.length) o[n] = src[n]!;
  return o;
}

function haarBack(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  const n = src.length & ~1;
  const half = n >> 1;
  for (let i = 0; i < half; i++) {
    const a = src[i]!;
    const d = src[half + i]!;
    o[i * 2] = a;
    o[i * 2 + 1] = (a + d) & 255;
  }
  if (n < src.length) o[n] = src[n]!;
  return o;
}

/** Two-octave Haar. Second zoom is on the coarse half only. */
function haar2Forward(src: Uint8Array): Uint8Array {
  const mid = haarForward(src);
  const n = src.length & ~1;
  const half = n >> 1;
  const coarse = haarForward(mid.subarray(0, half));
  const o = mid.slice();
  o.set(coarse, 0);
  return o;
}

function haar2Back(src: Uint8Array): Uint8Array {
  const n = src.length & ~1;
  const half = n >> 1;
  const coarse = haarBack(src.subarray(0, half));
  const mid = src.slice();
  mid.set(coarse, 0);
  return haarBack(mid);
}

function sampleAt(src: Uint8Array, i: number): number {
  return src[i * 2]! | (src[i * 2 + 1]! << 8);
}

function writeSample(dst: Uint8Array, i: number, s: number) {
  dst[i * 2] = s & 255;
  dst[i * 2 + 1] = (s >>> 8) & 255;
}

function pcmDelta(src: Uint8Array, lag: 1 | 2): Uint8Array {
  const o = new Uint8Array(src.length);
  const n = src.length & ~1;
  const samples = n >> 1;
  const warm = lag === 1 ? 1 : 2;
  for (let i = 0; i < samples && i < warm; i++) writeSample(o, i, sampleAt(src, i));
  for (let i = warm; i < samples; i++) {
    const s = sampleAt(src, i);
    const pred = sampleAt(src, i - lag);
    writeSample(o, i, (s - pred) & 0xffff);
  }
  for (let i = n; i < src.length; i++) o[i] = src[i]!;
  return o;
}

function pcmDeltaBack(src: Uint8Array, lag: 1 | 2): Uint8Array {
  const o = new Uint8Array(src.length);
  const n = src.length & ~1;
  const samples = n >> 1;
  const warm = lag === 1 ? 1 : 2;
  for (let i = 0; i < samples && i < warm; i++) writeSample(o, i, sampleAt(src, i));
  for (let i = warm; i < samples; i++) {
    const d = sampleAt(src, i);
    const pred = sampleAt(o, i - lag);
    writeSample(o, i, (d + pred) & 0xffff);
  }
  for (let i = n; i < src.length; i++) o[i] = src[i]!;
  return o;
}

/** Order-2 int16 predictor: s[i] - (2*s[i-1] - s[i-2]). */
function pcm4Forward(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  const n = src.length & ~1;
  const samples = n >> 1;
  if (samples > 0) writeSample(o, 0, sampleAt(src, 0));
  if (samples > 1) writeSample(o, 1, sampleAt(src, 1));
  let p1 = samples > 0 ? sampleAt(src, 0) : 0;
  let p0 = samples > 1 ? sampleAt(src, 1) : 0;
  for (let i = 2; i < samples; i++) {
    const s = sampleAt(src, i);
    const pred = (2 * p0 - p1) & 0xffff;
    writeSample(o, i, (s - pred) & 0xffff);
    p1 = p0;
    p0 = s;
  }
  for (let i = n; i < src.length; i++) o[i] = src[i]!;
  return o;
}

function pcm4Back(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  const n = src.length & ~1;
  const samples = n >> 1;
  if (samples > 0) writeSample(o, 0, sampleAt(src, 0));
  if (samples > 1) writeSample(o, 1, sampleAt(src, 1));
  let p1 = samples > 0 ? sampleAt(o, 0) : 0;
  let p0 = samples > 1 ? sampleAt(o, 1) : 0;
  for (let i = 2; i < samples; i++) {
    const d = sampleAt(src, i);
    const pred = (2 * p0 - p1) & 0xffff;
    const s = (d + pred) & 0xffff;
    writeSample(o, i, s);
    p1 = p0;
    p0 = s;
  }
  for (let i = n; i < src.length; i++) o[i] = src[i]!;
  return o;
}

function abs16(d: number): number {
  const s = (d << 16) >> 16;
  return s < 0 ? -s : s;
}

/**
 * Flatten-and-amplify. Each block of 32 samples takes order-2 only when
 * that predictor's absolute residual is strictly smaller (headroom).
 * Otherwise the block stays on the one-sample step. The choice bit is
 * the amplification key. Warmup samples are stored raw.
 */
function flatForward(src: Uint8Array): { residual: Uint8Array; map: Uint8Array; nBlocks: number } {
  const n = src.length & ~1;
  const samples = n >> 1;
  const nBlocks = Math.max(1, Math.ceil(samples / FLAT_BLOCK));
  const map = new Uint8Array((nBlocks + 7) >> 3);
  const o = new Uint8Array(src.length);
  if (samples > 0) writeSample(o, 0, sampleAt(src, 0));
  if (samples > 1) writeSample(o, 1, sampleAt(src, 1));
  let p1 = samples > 0 ? sampleAt(src, 0) : 0;
  let p0 = samples > 1 ? sampleAt(src, 1) : 0;
  for (let i = 2; i < samples; ) {
    const block = Math.floor(i / FLAT_BLOCK);
    const end = Math.min(samples, (block + 1) * FLAT_BLOCK);
    let cost1 = 0;
    let cost2 = 0;
    let a1 = p1;
    let a0 = p0;
    for (let j = i; j < end; j++) {
      const s = sampleAt(src, j);
      cost1 += abs16((s - a0) & 0xffff);
      cost2 += abs16((s - ((2 * a0 - a1) & 0xffff)) & 0xffff);
      a1 = a0;
      a0 = s;
    }
    const use2 = cost2 < cost1;
    if (use2) map[block >> 3] = (map[block >> 3]! | (1 << (block & 7))) & 255;
    for (let j = i; j < end; j++) {
      const s = sampleAt(src, j);
      const pred = use2 ? (2 * p0 - p1) & 0xffff : p0;
      writeSample(o, j, (s - pred) & 0xffff);
      p1 = p0;
      p0 = s;
    }
    i = end;
  }
  for (let i = n; i < src.length; i++) o[i] = src[i]!;
  return { residual: o, map, nBlocks };
}

function flatBack(src: Uint8Array, map: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  const n = src.length & ~1;
  const samples = n >> 1;
  if (samples > 0) writeSample(o, 0, sampleAt(src, 0));
  if (samples > 1) writeSample(o, 1, sampleAt(src, 1));
  let p1 = samples > 0 ? sampleAt(o, 0) : 0;
  let p0 = samples > 1 ? sampleAt(o, 1) : 0;
  for (let i = 2; i < samples; i++) {
    const block = Math.floor(i / FLAT_BLOCK);
    const use2 = ((map[block >> 3] ?? 0) >> (block & 7)) & 1;
    const d = sampleAt(src, i);
    const pred = use2 ? (2 * p0 - p1) & 0xffff : p0;
    const s = (d + pred) & 0xffff;
    writeSample(o, i, s);
    p1 = p0;
    p0 = s;
  }
  for (let i = n; i < src.length; i++) o[i] = src[i]!;
  return o;
}

function forward(src: Uint8Array, method: number): Uint8Array {
  if (method === 2) return stepForward(src);
  if (method === 3) return laneForward(src);
  if (method === 4) return splitForward(src);
  if (method === 5) return lag2Forward(src);
  if (method === 6) return lag8Forward(src);
  if (method === 7) return lpcForward(src);
  if (method === 8) return haarForward(src);
  if (method === 9) return haar2Forward(src);
  if (method === 11) return pcmDelta(src, 1);
  if (method === 12) return pcmDelta(src, 2);
  if (method === 13) return pcm4Forward(src);
  return src;
}

function back(src: Uint8Array, method: number): Uint8Array {
  if (method === 2) return stepBack(src);
  if (method === 3) return laneBack(src);
  if (method === 4) return splitBack(src);
  if (method === 5) return lag2Back(src);
  if (method === 6) return lag8Back(src);
  if (method === 7) return lpcBack(src);
  if (method === 8) return haarBack(src);
  if (method === 9) return haar2Back(src);
  if (method === 11) return pcmDeltaBack(src, 1);
  if (method === 12) return pcmDeltaBack(src, 2);
  if (method === 13) return pcm4Back(src);
  return src;
}

function spread(src: Uint8Array): number {
  const n = Math.min(src.length, 4096);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = src[i]!;
    sum += v < 128 ? v : 256 - v;
  }
  return sum / n;
}

function residualMetrics(residual: Uint8Array): { reconstructible: number; phiInt: number } {
  const n = residual.length;
  if (n === 0) return { reconstructible: 1, phiInt: 0 };
  let clear = 0;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const v = residual[i]!;
    const s = v < 128 ? v : v - 256;
    const a = s < 0 ? -s : s;
    acc += a;
    if (a <= PHI_FLOOR) clear++;
  }
  return { reconstructible: clear / n, phiInt: acc / n / 128 };
}

/** Flash packs the raw seat plus the one residual that actually gets smaller. Tight tries every pure seat. */
function methodsFor(src: Uint8Array, effort: Effort): number[] {
  if (src.length < 64) return PURE_METHODS;
  // Huge inputs already seat on long matches. Keep the sample predictors, skip the byte zooms.
  if (effort === "tight" && src.length > 1_500_000) return [1, 2, 5, 11, 12, 13];
  if (effort === "tight") return PURE_METHODS;
  const base = spread(src);
  let best = 1;
  let bestSpread = base;
  const sample = src.subarray(0, Math.min(src.length, 8192));
  for (const method of PURE_METHODS) {
    if (method === 1) continue;
    const score = spread(forward(sample, method));
    if (score < bestSpread * 0.85) {
      bestSpread = score;
      best = method;
    }
  }
  return best === 1 ? [1] : [1, best];
}

/** Code the seat stream. Raw deflate, only kept when it is smaller. */
function codeSeats(seats: Uint8Array): Uint8Array | null {
  if (seats.length < 32) return null;
  const coded9 = deflateRawSync(seats, { level: 9 });
  const coded6 = deflateRawSync(seats, { level: 6 });
  const best = coded9.length < coded6.length ? coded9 : coded6;
  return best.length < seats.length ? best : null;
}

function withEntropy(c: Compressed): Compressed {
  const coded = codeSeats(c.packed);
  if (!coded) return c;
  return { ...c, method: c.method | ENTROPY, packed: coded };
}

function consider(best: Compressed, next: Compressed): Compressed {
  const scored = withEntropy(next);
  return scored.packed.length < best.packed.length ? scored : best;
}

function tryFlat(src: Uint8Array, effort: Effort): Compressed | null {
  if (src.length < 64 || (src.length & 1) !== 0) return null;
  const flat = flatForward(src);
  const lz = lzCompress(flat.residual, effort);
  const mapLen = flat.map.length;
  const packed = new Uint8Array(4 + mapLen + lz.packed.length);
  const view = new DataView(packed.buffer);
  view.setUint32(0, flat.nBlocks, true);
  packed.set(flat.map, 4);
  packed.set(lz.packed, 4 + mapLen);
  const metrics = residualMetrics(flat.residual);
  return {
    method: 10,
    methodName: "flat",
    packed,
    seated: lz.seated,
    booked: lz.booked,
    reconstructible: metrics.reconstructible,
    phiInt: metrics.phiInt,
  };
}

export function compressBytes(src: Uint8Array, effort: Effort = "flash"): Compressed {
  const storedMetrics = residualMetrics(src);
  let best: Compressed = {
    method: 0,
    methodName: "stored",
    packed: src,
    seated: 0,
    booked: src.length,
    reconstructible: storedMetrics.reconstructible,
    phiInt: storedMetrics.phiInt,
  };

  for (const method of methodsFor(src, effort)) {
    const residual = forward(src, method);
    const metrics = residualMetrics(residual);
    const efforts: Effort[] = effort === "tight" ? ["flash", "tight"] : ["flash"];
    for (const pass of efforts) {
      const lz = lzCompress(residual, pass);
      best = consider(best, {
        method,
        methodName: methodName(method),
        packed: lz.packed,
        seated: lz.seated,
        booked: lz.booked,
        reconstructible: metrics.reconstructible,
        phiInt: metrics.phiInt,
      });
    }
  }

  if (effort === "tight" && src.length <= 1_500_000) {
    const flat = tryFlat(src, effort);
    if (flat) best = consider(best, flat);
    const flatFlash = tryFlat(src, "flash");
    if (flatFlash) best = consider(best, flatFlash);
  }

  // Dual-inverse chain per seat. A later seat's third stage can beat an
  // earlier seat that won the first pass. Flat keeps its own map.
  const stageSeats = src.length > 1_500_000 ? [best.method & 0x0f] : methodsFor(src, effort);
  const stage2Methods = src.length > 1_500_000 ? [2, 12] : [2, 3, 5, 6, 8, 11, 12, 13];
  const passes: Effort[] = effort === "tight" ? ["flash", "tight"] : ["flash"];
  if (src.length > 64) {
    for (const seat of stageSeats) {
      if (seat === 0 || seat === 1 || seat === 10) continue;
      const residual = forward(src, seat);
      let best2 = 0;
      let best2Len = Number.POSITIVE_INFINITY;
      for (const method2 of stage2Methods) {
        if (method2 === seat) continue;
        const residual2 = forward(residual, method2);
        const metrics = residualMetrics(residual2);
        for (const pass of passes) {
          const lz2 = lzCompress(residual2, pass);
          const prefixed = new Uint8Array(1 + lz2.packed.length);
          prefixed[0] = method2;
          prefixed.set(lz2.packed, 1);
          const scored = withEntropy({
            method: seat | STAGE2,
            methodName: methodName(seat),
            packed: prefixed,
            seated: lz2.seated,
            booked: lz2.booked,
            method2,
            reconstructible: metrics.reconstructible,
            phiInt: metrics.phiInt,
          });
          if (scored.packed.length < best2Len) {
            best2Len = scored.packed.length;
            best2 = method2;
          }
          if (scored.packed.length < best.packed.length) best = scored;
        }
      }
      if (!best2 || src.length > 1_500_000) continue;
      const residual2 = forward(forward(src, seat), best2);
      for (const method3 of [2, 5, 8, 12]) {
        if (method3 === seat || method3 === best2) continue;
        const residual3 = forward(residual2, method3);
        const metrics = residualMetrics(residual3);
        for (const pass of passes) {
          const lz3 = lzCompress(residual3, pass);
          const prefixed = new Uint8Array(2 + lz3.packed.length);
          prefixed[0] = best2 & 255;
          prefixed[1] = method3;
          prefixed.set(lz3.packed, 2);
          best = consider(best, {
            method: seat | STAGE2 | STAGE3,
            methodName: methodName(seat),
            packed: prefixed,
            seated: lz3.seated,
            booked: lz3.booked,
            method2: best2,
            reconstructible: metrics.reconstructible,
            phiInt: metrics.phiInt,
          });
        }
      }
    }
  }

  // New 0.3 seats. Size-gated against the old seats, so periodic tones and
  // long-run binaries can still win on the LZ seats.
  if (src.length >= 32 && src.length <= 8_000_000) {
    const range = encodeSeatA(src);
    if (range) {
      const metrics = residualMetrics(src);
      best = consider(best, {
        method: METHOD_RANGE,
        methodName: "range",
        packed: range,
        seated: 0,
        booked: src.length,
        reconstructible: metrics.reconstructible,
        phiInt: metrics.phiInt,
      });
    }
  }
  if (effort === "tight" && src.length >= 64 && src.length <= 8_000_000) {
    const lms = encodeSeatB(src);
    if (lms) {
      const metrics = residualMetrics(src);
      best = consider(best, {
        method: METHOD_LMS,
        methodName: "lms",
        packed: lms,
        seated: 0,
        booked: src.length,
        reconstructible: metrics.reconstructible,
        phiInt: metrics.phiInt,
      });
    }
    const med = encodeSeatD(src);
    if (med) {
      const metrics = residualMetrics(src);
      best = consider(best, {
        method: METHOD_MED,
        methodName: "med",
        packed: med,
        seated: 0,
        booked: src.length,
        reconstructible: metrics.reconstructible,
        phiInt: metrics.phiInt,
      });
    }
  }
  const pnm = src.length >= 10 && src[0] === 0x50 && (src[1] === 0x35 || src[1] === 0x36);
  if (effort === "tight" && !pnm && src.length >= 32 && src.length <= 2_000_000) {
    const mix = encodeSeatC(src);
    const metrics = residualMetrics(src);
    best = consider(best, {
      method: METHOD_MIX,
      methodName: "mix",
      packed: mix,
      seated: 0,
      booked: src.length,
      reconstructible: metrics.reconstructible,
      phiInt: metrics.phiInt,
    });
  }

  if ((best.method & ENTROPY) === 0) best = withEntropy(best);
  return best;
}

function flatExpand(body: Uint8Array, size: number): Uint8Array {
  if (body.length < 4) throw new Error("ResZ flat seat is truncated.");
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const nBlocks = view.getUint32(0, true);
  const mapLen = (nBlocks + 7) >> 3;
  if (nBlocks > size + 1 || body.length < 4 + mapLen) throw new Error("ResZ flat seat is truncated.");
  const map = body.subarray(4, 4 + mapLen);
  const residual = lzExpand(body.subarray(4 + mapLen), size);
  return flatBack(residual, map);
}

export function decompressBytes(packed: Uint8Array, size: number, method: number): Uint8Array {
  const inflated = method & ENTROPY ? inflateRawSync(packed) : packed;
  const body = inflated instanceof Uint8Array ? inflated : new Uint8Array(inflated);
  const hasStage2 = (method & STAGE2) !== 0;
  const hasStage3 = (method & STAGE3) !== 0;
  const seat = seatId(method);

  if (seat === 0) {
    if (body.length !== size) throw new Error("Stored ResZ block has the wrong length.");
    return body;
  }
  if (seat === 10) {
    if (hasStage2 || hasStage3) throw new Error("ResZ flat seat has no outer residual.");
    return flatExpand(body, size);
  }
  if (seat === METHOD_RANGE) return decodeSeatA(body, size);
  if (seat === METHOD_LMS) return decodeSeatB(body, size);
  if (seat === METHOD_MIX) return decodeSeatC(body, size);
  if (seat === METHOD_MED) return decodeSeatD(body, size);
  if (seat === METHOD_HYBRID) throw new Error("Hybrid LOSSY blocks are opened at the pack layer.");
  if (seat < 1 || seat > 13) throw new Error("Unknown ResZ method.");

  let recovered: Uint8Array;
  if (hasStage3) {
    if (body.length < 2) throw new Error("ResZ stage3 truncated.");
    const method2 = body[0]!;
    const method3 = body[1]!;
    recovered = lzExpand(body.subarray(2), size);
    recovered = back(recovered, method3);
    recovered = back(recovered, method2);
  } else if (hasStage2) {
    if (body.length < 1) throw new Error("ResZ stage2 truncated.");
    const method2 = body[0]!;
    recovered = lzExpand(body.subarray(1), size);
    recovered = back(recovered, method2);
  } else {
    recovered = lzExpand(body, size);
  }
  return back(recovered, seat);
}

export function fnv32(data: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
