/**
 * Seat 16: bitwise logistic context mixing (sandbox proto C).
 * Models: O0–O4, word, and a 4-byte match model. Integer mixer after
 * table lookup of stretch/squash. Exact restore.
 */

import { RangeDecoder, RangeEncoder } from "./rc.ts";

const STRETCH = new Int16Array(4096);
const SQUASH = new Uint16Array(4096);

function lround(x: number): number {
  return x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
}

for (let i = 0; i < 4096; i++) {
  const p = (i + 0.5) / 4096;
  let s = Math.log(p / (1 - p)) * 256;
  if (s < -2047) s = -2047;
  if (s > 2047) s = 2047;
  STRETCH[i] = lround(s);
}
for (let i = 0; i < 4096; i++) {
  const s = (i - 2048) / 256;
  const p = 1 / (1 + Math.exp(-s));
  let pi = lround(p * 4096);
  if (pi < 1) pi = 1;
  if (pi > 4095) pi = 4095;
  SQUASH[i] = pi;
}

function stretch(p: number): number {
  return STRETCH[p & 4095]!;
}

function squash(s: number): number {
  if (s < -2048) return SQUASH[0]!;
  if (s > 2047) return SQUASH[4095]!;
  return SQUASH[s + 2048]!;
}

class CtxTable {
  p: Uint16Array;
  n: Uint8Array;
  constructor(size: number) {
    this.p = new Uint16Array(size);
    this.p.fill(2048);
    this.n = new Uint8Array(size);
  }
  update(i: number, bit: number): void {
    const n = this.n[i]!;
    const rate = n < 4 ? 2 : n < 16 ? 3 : n < 64 ? 4 : 5;
    let p = this.p[i]!;
    if (bit) p += (4096 - p) >> rate;
    else p -= p >> rate;
    if (p < 1) p = 1;
    if (p > 4095) p = 4095;
    this.p[i] = p;
    if (n < 255) this.n[i] = n + 1;
  }
}

class MatchModel {
  static readonly HSIZE = 1 << 20;
  ht = new Uint32Array(MatchModel.HSIZE);
  buf: Uint8Array;
  n = 0;
  matchPos = 0;
  matchLen = 0;

  constructor(reserve: number) {
    this.ht.fill(0xffffffff);
    this.buf = new Uint8Array(Math.max(16, reserve));
  }

  private hash4(a: number, b: number, c: number, d: number): number {
    const h = (a | (b << 8) | (c << 16) | (d << 24)) >>> 0;
    return (Math.imul(h, 2654435761) >>> 12) & (MatchModel.HSIZE - 1);
  }

  onByte(b: number): void {
    if (this.n >= this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.n++] = b;
    const n = this.n;
    if (this.matchLen > 0) {
      if (this.matchPos < n - 1 && this.buf[this.matchPos] === b) {
        this.matchPos++;
        if (this.matchLen < 255) this.matchLen++;
      } else {
        this.matchLen = 0;
      }
    }
    if (n >= 4) {
      const h = this.hash4(this.buf[n - 4]!, this.buf[n - 3]!, this.buf[n - 2]!, this.buf[n - 1]!);
      const prev = this.ht[h]!;
      this.ht[h] = n;
      if (this.matchLen === 0 && prev !== 0xffffffff && prev < n) {
        if (
          prev >= 4 &&
          this.buf[prev - 1] === this.buf[n - 1] &&
          this.buf[prev - 2] === this.buf[n - 2] &&
          this.buf[prev - 3] === this.buf[n - 3] &&
          this.buf[prev - 4] === this.buf[n - 4]
        ) {
          this.matchPos = prev;
          this.matchLen = 4;
        }
      }
    }
  }

  predict(c0: number, bitIdx: number): number {
    if (this.matchLen === 0 || this.matchPos >= this.n) return 2048;
    const mb = this.buf[this.matchPos]!;
    const shift = 8 - bitIdx;
    if (bitIdx > 0 && mb >> shift !== (c0 & ((1 << bitIdx) - 1))) return 2048;
    const predBit = (mb >> (7 - bitIdx)) & 1;
    const conf = this.matchLen < 64 ? this.matchLen : 64;
    const delta = 2048 - Math.floor(2048 / (conf + 1));
    let p = predBit ? 2048 + delta : 2048 - delta;
    if (p < 4) p = 4;
    if (p > 4092) p = 4092;
    return p;
  }
}

function mix32(x: number): number {
  x = x >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

class CMCodec {
  static readonly NMODELS = 7;
  m0 = new CtxTable(256);
  m1 = new CtxTable(65536);
  m2 = new CtxTable(1 << 20);
  m3 = new CtxTable(1 << 21);
  m4 = new CtxTable(1 << 21);
  mw = new CtxTable(1 << 20);
  mm: MatchModel;
  w: Int32Array; // 256 * 7
  sse: Uint16Array; // 256 * 33
  c1 = 0;
  c2 = 0;
  c3 = 0;
  c4 = 0;
  wordH = 0;

  // scratch prediction state
  i0 = 0;
  i1 = 0;
  i2 = 0;
  i3 = 0;
  i4 = 0;
  iw = 0;
  x0 = 0;
  x1 = 0;
  x2 = 0;
  x3 = 0;
  x4 = 0;
  x5 = 0;
  x6 = 0;
  pMix = 2048;
  pSse = 2048;
  sseQ = 0;
  sseW = 0;
  mixCtx = 0;
  c0Val = 0;

  constructor(reserve: number) {
    this.mm = new MatchModel(reserve);
    this.w = new Int32Array(256 * 7);
    this.w.fill(1024);
    this.sse = new Uint16Array(256 * 33);
    for (let i = 0; i < 256; i++) {
      for (let q = 0; q <= 32; q++) {
        let p = Math.floor((q * 4096) / 32);
        if (p < 1) p = 1;
        if (p > 4095) p = 4095;
        this.sse[i * 33 + q] = p;
      }
    }
  }

  predictBit(c0: number, bitIdx: number): number {
    this.c0Val = c0;
    this.i0 = c0;
    this.i1 = (this.c1 << 8) | c0;
    this.i2 = mix32((this.c2 << 16) | (this.c1 << 8) | c0) & ((1 << 20) - 1);
    this.i3 = mix32((this.c3 << 24) | (this.c2 << 16) | (this.c1 << 8) | c0) & ((1 << 21) - 1);
    this.i4 = mix32(mix32((this.c4 << 24) | (this.c3 << 16) | (this.c2 << 8) | this.c1) ^ c0) & ((1 << 21) - 1);
    this.iw = mix32(this.wordH ^ (c0 << 17)) & ((1 << 20) - 1);

    this.x0 = stretch(this.m0.p[this.i0]!);
    this.x1 = stretch(this.m1.p[this.i1]!);
    this.x2 = stretch(this.m2.p[this.i2]!);
    this.x3 = stretch(this.m3.p[this.i3]!);
    this.x4 = stretch(this.m4.p[this.i4]!);
    this.x5 = stretch(this.mw.p[this.iw]!);
    this.x6 = stretch(this.mm.predict(c0, bitIdx));

    this.mixCtx = this.c1;
    const base = this.mixCtx * 7;
    let sum =
      this.w[base]! * this.x0 +
      this.w[base + 1]! * this.x1 +
      this.w[base + 2]! * this.x2 +
      this.w[base + 3]! * this.x3 +
      this.w[base + 4]! * this.x4 +
      this.w[base + 5]! * this.x5 +
      this.w[base + 6]! * this.x6;
    const s = sar32(sum, 12);
    this.pMix = squash(s);

    const sp = this.pMix * 32;
    this.sseQ = sp >> 12;
    this.sseW = sp & 4095;
    const p0 = this.sse[c0 * 33 + this.sseQ]!;
    const p1 = this.sse[c0 * 33 + this.sseQ + 1]!;
    const interp = (p0 * (4096 - this.sseW) + p1 * this.sseW) >> 12;
    let pf = (interp * 3 + this.pMix) >> 2;
    if (pf < 1) pf = 1;
    if (pf > 4095) pf = 4095;
    this.pSse = pf;
    return pf;
  }

  updateBit(bit: number): void {
    this.m0.update(this.i0, bit);
    this.m1.update(this.i1, bit);
    this.m2.update(this.i2, bit);
    this.m3.update(this.i3, bit);
    this.m4.update(this.i4, bit);
    this.mw.update(this.iw, bit);

    const err = (bit ? 4096 : 0) - this.pMix;
    const base = this.mixCtx * 7;
    const xs = [this.x0, this.x1, this.x2, this.x3, this.x4, this.x5, this.x6];
    for (let j = 0; j < 7; j++) {
      const dw = sar32(err * xs[j]!, 16);
      let w = this.w[base + j]! + dw;
      if (w < -32768) w = -32768;
      if (w > 32767) w = 32767;
      this.w[base + j] = w;
    }
    const target = bit ? 4096 : 0;
    const q = this.sseW >= 2048 ? this.sseQ + 1 : this.sseQ;
    const idx = this.c0Val * 33 + q;
    let cur = this.sse[idx]!;
    cur += (target - cur) >> 5;
    if (cur < 1) cur = 1;
    if (cur > 4095) cur = 4095;
    this.sse[idx] = cur;
  }

  finishByte(b: number): void {
    this.mm.onByte(b);
    this.c4 = this.c3;
    this.c3 = this.c2;
    this.c2 = this.c1;
    this.c1 = b;
    const alnum =
      (b >= 97 && b <= 122) || (b >= 65 && b <= 90) || (b >= 48 && b <= 57) || b === 95;
    if (alnum) this.wordH = (Math.imul(this.wordH, 131) + (b | 32)) >>> 0;
    else this.wordH = b;
  }
}

function sar32(n: number, s: number): number {
  return Math.floor(n / 2 ** s);
}

export function encodeSeatC(src: Uint8Array): Uint8Array {
  const cm = new CMCodec(src.length);
  const rc = new RangeEncoder();
  for (let i = 0; i < src.length; i++) {
    const b = src[i]!;
    let c0 = 1;
    for (let bitIdx = 0; bitIdx < 8; bitIdx++) {
      const bit = (b >> (7 - bitIdx)) & 1;
      const p = cm.predictBit(c0, bitIdx);
      rc.encode(p, bit);
      cm.updateBit(bit);
      c0 = (c0 << 1) | bit;
    }
    cm.finishByte(b);
  }
  return rc.finish();
}

export function decodeSeatC(packed: Uint8Array, size: number): Uint8Array {
  const cm = new CMCodec(size);
  const rc = new RangeDecoder(packed);
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    let c0 = 1;
    for (let bitIdx = 0; bitIdx < 8; bitIdx++) {
      const p = cm.predictBit(c0, bitIdx);
      const bit = rc.decode(p);
      cm.updateBit(bit);
      c0 = (c0 << 1) | bit;
    }
    const b = c0 & 255;
    out[i] = b;
    cm.finishByte(b);
  }
  return out;
}
