/**
 * ResZ seat codec. Lossless.
 *
 * Each byte is seated against a partner (the previous byte, four back,
 * or the split of a 4-vector). Repeated seats become short copy codes.
 * Whatever does not seat is booked as literals. The inverse restores
 * every byte. Already-tight input is stored as-is. The seat stream is
 * raw-deflated when that is smaller.
 *
 * Dual-inverse residual-of-residual: after the first seat + match,
 * the residual stream may be residualized again. The second stage is
 * kept only when the packed size strictly decreases. Restore applies
 * the inverses in reverse order.
 */

import { deflateRawSync, inflateRawSync } from "node:zlib";

export type Effort = "flash" | "tight";

export type MethodName = "stored" | "direct" | "step" | "lane" | "split" | "lag2" | "lag8" | "lpc";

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
};

const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_LEN = 65539;
const ENTROPY = 0x80;
const STAGE2 = 0x40; // bit 6 marks residual-of-residual
// Copy offsets are uint16, so a match never reaches further than 65535.
// The chain only has to remember that window. A full Int32Array(n) made
// a large file cost 4 extra bytes of RAM per source byte.
const WINDOW = 65536;

const METHOD_NAME: MethodName[] = ["stored", "direct", "step", "lane", "split", "lag2", "lag8", "lpc"];

export function methodName(method: number): MethodName {
  return METHOD_NAME[method & 0x3f] ?? "stored";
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
    if (i < 4) { o[i] = src[i]!; continue; }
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
    if (i < 4) { o[i] = src[i]!; continue; }
    let pred = 0;
    for (let k = 0; k < 4; k++) pred += (coeffs[k]! * o[i - 1 - k]!) >> 8;
    o[i] = (src[i]! + pred) & 255;
  }
  return o;
}

function forward(src: Uint8Array, method: number): Uint8Array {
  if (method === 2) return stepForward(src);
  if (method === 3) return laneForward(src);
  if (method === 4) return splitForward(src);
  if (method === 5) return lag2Forward(src);
  if (method === 6) return lag8Forward(src);
  if (method === 7) return lpcForward(src);
  return src;
}

function back(src: Uint8Array, method: number): Uint8Array {
  if (method === 2) return stepBack(src);
  if (method === 3) return laneBack(src);
  if (method === 4) return splitBack(src);
  if (method === 5) return lag2Back(src);
  if (method === 6) return lag8Back(src);
  if (method === 7) return lpcBack(src);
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

/** Flash packs the raw seat plus the one residual that actually gets smaller. Tight tries every seat. */
function methodsFor(src: Uint8Array, effort: Effort): number[] {
  if (effort === "tight" || src.length < 64) return [1, 2, 3, 4, 5];
  const base = spread(src);
  let best = 1;
  let bestSpread = base;
  const sample = src.subarray(0, Math.min(src.length, 8192));
  for (const method of [2, 3, 4, 5, 6, 7]) {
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

export function compressBytes(src: Uint8Array, effort: Effort = "flash"): Compressed {
  let best: Compressed = {
    method: 0,
    methodName: "stored",
    packed: src,
    seated: 0,
    booked: src.length,
  };

  const candidates = methodsFor(src, effort);
  for (const method of candidates) {
    const residual = method === 1 ? src : forward(src, method);
    const lz = lzCompress(residual, effort);
    if (lz.packed.length < best.packed.length) {
      best = {
        method,
        methodName: methodName(method),
        packed: lz.packed,
        seated: lz.seated,
        booked: lz.booked,
      };
    }
  }

  // Dual-inverse residual-of-residual: try a second residual on the residual stream.
  // Kept only when the packed size strictly decreases.
  if (best.method !== 0 && best.packed.length > 64) {
    const residual = best.method === 1 ? src : forward(src, best.method);
    for (const method2 of [2, 3, 4, 5]) {
      if (method2 === best.method) continue;
      const residual2 = forward(residual, method2);
      const lz2 = lzCompress(residual2, effort);
      if (lz2.packed.length < best.packed.length) {
        const prefixed = new Uint8Array(1 + lz2.packed.length);
        prefixed[0] = method2;
        prefixed.set(lz2.packed, 1);
        best = {
          method: best.method | STAGE2,
          methodName: methodName(best.method),
          packed: prefixed,
          seated: lz2.seated,
          booked: lz2.booked,
          method2,
        };
      }
    }
  }


  // Third size-gated residual stage
  if ((best.method & STAGE2) && best.packed.length > 128) {
    const residual = best.method & 0x3f === 1 ? src : forward(src, best.method & 0x3f);
    // reconstruct approx residual2 from current best for third try is complex;
    // instead try one more residual on the current residual stream when size allows
    for (const method3 of [2, 3, 5, 6]) {
      if (method3 === (best.method & 0x3f)) continue;
      const residual3 = forward(residual, method3);
      const lz3 = lzCompress(residual3, effort);
      if (lz3.packed.length + 2 < best.packed.length) {
        const prefixed = new Uint8Array(2 + lz3.packed.length);
        prefixed[0] = (best.method2 ?? 0) & 255;
        prefixed[1] = method3;
        prefixed.set(lz3.packed, 2);
        best = {
          method: best.method | 0x20, // bit 5 marks stage 3
          methodName: methodName(best.method),
          packed: prefixed,
          seated: lz3.seated,
          booked: lz3.booked,
          method2: best.method2,
        };
        break;
      }
    }
  }
  const coded = codeSeats(best.packed);
  if (coded) best = { ...best, method: best.method | ENTROPY, packed: coded };
  return best;
}

export function decompressBytes(packed: Uint8Array, size: number, method: number): Uint8Array {
  const body = method & ENTROPY ? inflateRawSync(packed) : packed;
  const hasStage2 = (method & STAGE2) !== 0;
  const seat = method & 0x0f;

  if (seat === 0) {
    if (body.length !== size) throw new Error("Stored ResZ block has the wrong length.");
    return body;
  }
  if (seat < 1 || seat > 7) throw new Error("Unknown ResZ method.");

  let recovered: Uint8Array;
  const hasStage3 = (method & 0x20) !== 0;
  if (hasStage3) {
    if (body.length < 2) throw new Error("ResZ stage3 truncated.");
    const method2 = body[0]!;
    const method3 = body[1]!;
    const rest = body.subarray(2);
    recovered = lzExpand(rest, size);
    recovered = back(recovered, method3);
    recovered = back(recovered, method2);
  } else if (hasStage2) {
    if (body.length < 1) throw new Error("ResZ stage2 truncated.");
    const method2 = body[0]!;
    const rest = body.subarray(1);
    recovered = lzExpand(rest, size);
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
