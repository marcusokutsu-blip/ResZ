/**
 * Seat 15: 256→32→16 sign-sign LMS cascade on a first-order predictor,
 * optional cross-channel stereo filter, adaptive range coder (sandbox proto B).
 * Integer-only. Exact restore.
 */

import { RangeDecoder, RangeEncoder, ResidualModel, asInt32, readI16, sar, writeI16 } from "./rc.ts";

class SignLMS {
  w: Int32Array;
  hist: Int32Array;
  sgn: Int8Array;
  pos = 0;
  readonly mask: number;
  readonly taps: number;
  readonly shift: number;

  constructor(taps: number, shift: number) {
    this.taps = taps;
    this.shift = shift;
    this.w = new Int32Array(taps);
    this.hist = new Int32Array(taps);
    this.sgn = new Int8Array(taps);
    this.mask = taps - 1;
  }

  predict(): number {
    let acc = 1 << (this.shift - 1);
    const pos = this.pos;
    const mask = this.mask;
    const w = this.w;
    const hist = this.hist;
    for (let i = 0; i < this.taps; i++) {
      acc += w[i]! * hist[(pos + i) & mask]!;
    }
    return asInt32(sar(acc, this.shift));
  }

  update(err: number, val: number): void {
    const pos = this.pos;
    const mask = this.mask;
    const w = this.w;
    const sgn = this.sgn;
    if (err > 0) {
      for (let i = 0; i < this.taps; i++) w[i] = asInt32(w[i]! + sgn[(pos + i) & mask]!);
    } else if (err < 0) {
      for (let i = 0; i < this.taps; i++) w[i] = asInt32(w[i]! - sgn[(pos + i) & mask]!);
    }
    const next = (pos - 1) & mask;
    this.pos = next;
    this.hist[next] = val;
    this.sgn[next] = val > 0 ? 1 : val < 0 ? -1 : 0;
  }
}

class ChannelLadder {
  prev1 = 0;
  f256 = new SignLMS(256, 13);
  f32 = new SignLMS(32, 11);
  f16 = new SignLMS(16, 10);

  encodeSample(x: number): number {
    const r0 = x - this.prev1;
    this.prev1 = x;
    const p1 = this.f256.predict();
    const r1 = r0 - p1;
    this.f256.update(r1, r0);
    const p2 = this.f32.predict();
    const r2 = r1 - p2;
    this.f32.update(r2, r1);
    const p3 = this.f16.predict();
    const r3 = r2 - p3;
    this.f16.update(r3, r2);
    return r3;
  }

  decodeSample(r3: number): number {
    const p1 = this.f256.predict();
    const p2 = this.f32.predict();
    const p3 = this.f16.predict();
    const r2 = r3 + p3;
    this.f16.update(r3, r2);
    const r1 = r2 + p2;
    this.f32.update(r2, r1);
    const r0 = r1 + p1;
    this.f256.update(r1, r0);
    const x = r0 + this.prev1;
    this.prev1 = x;
    return x;
  }
}

class CrossFilter {
  static readonly TAPS = 16;
  static readonly SHIFT = 10;
  w = new Int32Array(16);
  hist = new Int32Array(16);
  sgn = new Int8Array(16);
  pos = 0;

  predict(refNow: number): number {
    this.pos = (this.pos - 1) & 15;
    this.hist[this.pos] = refNow;
    this.sgn[this.pos] = refNow > 0 ? 1 : refNow < 0 ? -1 : 0;
    let acc = 1 << (CrossFilter.SHIFT - 1);
    for (let i = 0; i < 16; i++) {
      acc += this.w[i]! * this.hist[(this.pos + i) & 15]!;
    }
    return asInt32(sar(acc, CrossFilter.SHIFT));
  }

  update(err: number): void {
    if (err > 0) {
      for (let i = 0; i < 16; i++) this.w[i] = asInt32(this.w[i]! + this.sgn[(this.pos + i) & 15]!);
    } else if (err < 0) {
      for (let i = 0; i < 16; i++) this.w[i] = asInt32(this.w[i]! - this.sgn[(this.pos + i) & 15]!);
    }
  }
}

function encodeFront(L: Int32Array, R: Int32Array | null, front: number): Uint8Array {
  const rc = new RangeEncoder();
  const nf = L.length;
  const lad0 = new ChannelLadder();
  const lad1 = new ChannelLadder();
  const xf = new CrossFilter();
  const rm0 = new ResidualModel();
  const rm1 = new ResidualModel();
  let avg0 = 64;
  let avg1 = 64;
  const ch = R ? 2 : 1;

  for (let i = 0; i < nf; i++) {
    let a = L[i]!;
    let b = R ? R[i]! : 0;
    if (ch === 2 && front === 1) {
      const s = a - b;
      a = b + (s >> 1);
      b = s;
    } else if (ch === 2 && front === 2) {
      b = a - b;
    }
    const r0 = lad0.encodeSample(a);
    rm0.encode(rc, r0, ResidualModel.magCtx(avg0 >> 4));
    avg0 = avg0 - (avg0 >> 4) + Math.abs(r0);
    if (ch === 2) {
      const r1 = lad1.encodeSample(b);
      const xp = xf.predict(r0);
      const e1 = r1 - xp;
      xf.update(e1);
      rm1.encode(rc, e1, ResidualModel.magCtx(avg1 >> 4));
      avg1 = avg1 - (avg1 >> 4) + Math.abs(e1);
    }
  }
  return rc.finish();
}

function decodeFront(
  data: Uint8Array,
  nf: number,
  ch: number,
  front: number,
): { L: Int32Array; R: Int32Array | null } {
  const rc = new RangeDecoder(data);
  const L = new Int32Array(nf);
  const R = ch === 2 ? new Int32Array(nf) : null;
  const lad0 = new ChannelLadder();
  const lad1 = new ChannelLadder();
  const xf = new CrossFilter();
  const rm0 = new ResidualModel();
  const rm1 = new ResidualModel();
  let avg0 = 64;
  let avg1 = 64;

  for (let i = 0; i < nf; i++) {
    const r0 = rm0.decode(rc, ResidualModel.magCtx(avg0 >> 4));
    avg0 = avg0 - (avg0 >> 4) + Math.abs(r0);
    const a = lad0.decodeSample(r0);
    let b = 0;
    if (ch === 2) {
      const e1 = rm1.decode(rc, ResidualModel.magCtx(avg1 >> 4));
      avg1 = avg1 - (avg1 >> 4) + Math.abs(e1);
      const xp = xf.predict(r0);
      xf.update(e1);
      b = lad1.decodeSample(e1 + xp);
    }
    if (ch === 2 && front === 1) {
      const m = a;
      const s = b;
      R![i] = m - (s >> 1);
      L[i] = R![i]! + s;
    } else if (ch === 2 && front === 2) {
      L[i] = a;
      R![i] = a - b;
    } else {
      L[i] = a;
      if (ch === 2) R![i] = b;
    }
  }
  return { L, R };
}

function samplesFrom(src: Uint8Array, n: number, stride: number, off: number): Int32Array {
  const x = new Int32Array(n);
  for (let i = 0; i < n; i++) x[i] = readI16(src, (i * stride + off) * 2);
  return x;
}

/**
 * Packed: mode byte then range stream.
 *   bit 7: planar layout (two halves)
 *   bits 0-1: front (0 L/R or mono, 1 mid-side, 2 left-side)
 *   bit 6: stereo
 */
export function encodeSeatB(src: Uint8Array): Uint8Array | null {
  if ((src.length & 1) !== 0 || src.length < 64) return null;
  let best: Uint8Array | null = null;
  let bestMode = 0;
  const consider = (mode: number, body: Uint8Array) => {
    if (!best || body.length + 1 < best.length) {
      bestMode = mode;
      best = new Uint8Array(1 + body.length);
      best.set(body, 1);
    }
  };

  const samples = src.length >> 1;
  consider(0, encodeFront(samplesFrom(src, samples, 1, 0), null, 0));

  if ((src.length & 3) === 0) {
    const frames = src.length >> 2;
    const L = samplesFrom(src, frames, 2, 0);
    const R = samplesFrom(src, frames, 2, 1);
    for (let front = 0; front < 3; front++) {
      consider(0x40 | front, encodeFront(L, R, front));
    }
    const p0 = samplesFrom(src, frames, 1, 0);
    const p1 = new Int32Array(frames);
    for (let i = 0; i < frames; i++) p1[i] = readI16(src, (frames + i) * 2);
    consider(0x80 | 0x40, encodeFront(p0, p1, 0));
  }

  if (!best) return null;
  best[0] = bestMode;
  return best;
}

export function decodeSeatB(packed: Uint8Array, size: number): Uint8Array {
  if (packed.length < 1) throw new Error("ResZ LMS seat is truncated.");
  if ((size & 1) !== 0) throw new Error("ResZ LMS seat has an odd size.");
  const mode = packed[0]!;
  const body = packed.subarray(1);
  const stereo = (mode & 0x40) !== 0;
  const planar = (mode & 0x80) !== 0;
  const front = mode & 3;
  const out = new Uint8Array(size);

  if (!stereo) {
    const n = size >> 1;
    const { L } = decodeFront(body, n, 1, 0);
    for (let i = 0; i < n; i++) writeI16(out, i * 2, L[i]!);
    return out;
  }
  if ((size & 3) !== 0) throw new Error("ResZ LMS stereo seat size is not a whole frame.");
  const frames = size >> 2;
  const { L, R } = decodeFront(body, frames, 2, planar ? 0 : front);
  if (planar) {
    for (let i = 0; i < frames; i++) {
      writeI16(out, i * 2, L[i]!);
      writeI16(out, (frames + i) * 2, R![i]!);
    }
    return out;
  }
  for (let i = 0; i < frames; i++) {
    writeI16(out, i * 4, L[i]!);
    writeI16(out, i * 4 + 2, R![i]!);
  }
  return out;
}
