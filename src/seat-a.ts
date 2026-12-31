/**
 * Seat 14: adaptive range coder over ResZ-style residuals (sandbox proto A).
 * PCM path for even-length 16-bit sample streams; byte path otherwise.
 * Exact restore. Integer-only coder.
 */

import { BitModel, RangeDecoder, RangeEncoder, ResidualModel, readI16, writeI16 } from "./rc.ts";

function encodePcmChannel(rc: RangeEncoder, x: Int32Array, seat: number): void {
  const rm = new ResidualModel();
  const flatM = new BitModel();
  let avg = 64;
  const n = x.length;
  if (seat === 3) {
    for (let b = 0; b < n; b += 32) {
      const end = Math.min(n, b + 32);
      let c1 = 0;
      let c2 = 0;
      for (let i = b; i < end; i++) {
        const p1 = i >= 1 ? x[i - 1]! : 0;
        const p2 = i >= 2 ? 2 * x[i - 1]! - x[i - 2]! : p1;
        c1 += Math.abs(x[i]! - p1);
        c2 += Math.abs(x[i]! - p2);
      }
      const use2 = c2 < c1 ? 1 : 0;
      rc.encode(flatM.p, use2);
      flatM.update(use2, 4);
      for (let i = b; i < end; i++) {
        const p = use2
          ? i >= 2
            ? 2 * x[i - 1]! - x[i - 2]!
            : i >= 1
              ? x[i - 1]!
              : 0
          : i >= 1
            ? x[i - 1]!
            : 0;
        const r = x[i]! - p;
        rm.encode(rc, r, ResidualModel.magCtx(avg >> 4));
        avg = avg - (avg >> 4) + Math.abs(r);
      }
    }
  } else {
    for (let i = 0; i < n; i++) {
      let p = 0;
      if (seat === 0) p = i >= 1 ? x[i - 1]! : 0;
      else if (seat === 1) p = i >= 2 ? 2 * x[i - 1]! - x[i - 2]! : i >= 1 ? x[i - 1]! : 0;
      else {
        p =
          i >= 3
            ? 3 * x[i - 1]! - 3 * x[i - 2]! + x[i - 3]!
            : i >= 2
              ? 2 * x[i - 1]! - x[i - 2]!
              : i >= 1
                ? x[i - 1]!
                : 0;
      }
      const r = x[i]! - p;
      rm.encode(rc, r, ResidualModel.magCtx(avg >> 4));
      avg = avg - (avg >> 4) + Math.abs(r);
    }
  }
}

function decodePcmChannel(rc: RangeDecoder, n: number, seat: number): Int32Array {
  const rm = new ResidualModel();
  const flatM = new BitModel();
  let avg = 64;
  const x = new Int32Array(n);
  if (seat === 3) {
    for (let b = 0; b < n; b += 32) {
      const end = Math.min(n, b + 32);
      const use2 = rc.decode(flatM.p);
      flatM.update(use2, 4);
      for (let i = b; i < end; i++) {
        const p = use2
          ? i >= 2
            ? 2 * x[i - 1]! - x[i - 2]!
            : i >= 1
              ? x[i - 1]!
              : 0
          : i >= 1
            ? x[i - 1]!
            : 0;
        const r = rm.decode(rc, ResidualModel.magCtx(avg >> 4));
        x[i] = p + r;
        avg = avg - (avg >> 4) + Math.abs(r);
      }
    }
  } else {
    for (let i = 0; i < n; i++) {
      let p = 0;
      if (seat === 0) p = i >= 1 ? x[i - 1]! : 0;
      else if (seat === 1) p = i >= 2 ? 2 * x[i - 1]! - x[i - 2]! : i >= 1 ? x[i - 1]! : 0;
      else {
        p =
          i >= 3
            ? 3 * x[i - 1]! - 3 * x[i - 2]! + x[i - 3]!
            : i >= 2
              ? 2 * x[i - 1]! - x[i - 2]!
              : i >= 1
                ? x[i - 1]!
                : 0;
      }
      const r = rm.decode(rc, ResidualModel.magCtx(avg >> 4));
      x[i] = p + r;
      avg = avg - (avg >> 4) + Math.abs(r);
    }
  }
  return x;
}

function encodeBytesSeat(src: Uint8Array, seat: number): Uint8Array {
  const rc = new RangeEncoder();
  if (seat === 0) {
    const m = Array.from({ length: 256 * 256 }, () => new BitModel());
    let prev = 0;
    for (let i = 0; i < src.length; i++) {
      const b = src[i]!;
      let ctx = 1;
      const base = prev * 256;
      for (let bit = 7; bit >= 0; bit--) {
        const v = (b >> bit) & 1;
        rc.encode(m[base + ctx]!.p, v);
        m[base + ctx]!.update(v, 5);
        ctx = (ctx << 1) | v;
      }
      prev = b;
    }
  } else {
    const lag = seat === 1 ? 1 : seat === 2 ? 2 : 4;
    const rm = new ResidualModel();
    let avg = 16;
    for (let i = 0; i < src.length; i++) {
      const p = i >= lag ? src[i - lag]! : 0;
      let d = (src[i]! - p) & 255;
      if (d >= 128) d -= 256;
      rm.encode(rc, d, ResidualModel.magCtx(avg >> 4));
      avg = avg - (avg >> 4) + Math.abs(d);
    }
  }
  return rc.finish();
}

function decodeBytesSeat(data: Uint8Array, origLen: number, seat: number): Uint8Array {
  const rc = new RangeDecoder(data);
  const out = new Uint8Array(origLen);
  if (seat === 0) {
    const m = Array.from({ length: 256 * 256 }, () => new BitModel());
    let prev = 0;
    for (let i = 0; i < origLen; i++) {
      let ctx = 1;
      const base = prev * 256;
      for (let bit = 7; bit >= 0; bit--) {
        const v = rc.decode(m[base + ctx]!.p);
        m[base + ctx]!.update(v, 5);
        ctx = (ctx << 1) | v;
      }
      out[i] = ctx & 255;
      prev = out[i]!;
    }
  } else {
    const lag = seat === 1 ? 1 : seat === 2 ? 2 : 4;
    const rm = new ResidualModel();
    let avg = 16;
    for (let i = 0; i < origLen; i++) {
      const p = i >= lag ? out[i - lag]! : 0;
      const d = rm.decode(rc, ResidualModel.magCtx(avg >> 4));
      out[i] = (p + d) & 255;
      avg = avg - (avg >> 4) + Math.abs(d);
    }
  }
  return out;
}

function loadSamples(src: Uint8Array, n: number, stride: number, chOff: number): Int32Array {
  const x = new Int32Array(n);
  for (let i = 0; i < n; i++) x[i] = readI16(src, (i * stride + chOff) * 2);
  return x;
}

/**
 * Packed layout:
 *   byte 0: mode
 *     bit 7: PCM path
 *     PCM: bits 4-5 layout (0 interleaved/mono, 1 mid-side, 2 planar), bits 0-3 predictor seat
 *     bytes: bits 0-1 residual seat
 *   rest: range-coded stream
 */
export function encodeSeatA(src: Uint8Array): Uint8Array | null {
  if (src.length === 0) return null;
  let best: Uint8Array | null = null;
  let bestMode = 0;

  const tryCand = (mode: number, body: Uint8Array) => {
    if (!best || body.length + 1 < best.length) {
      bestMode = mode;
      best = new Uint8Array(1 + body.length);
      best[0] = mode;
      best.set(body, 1);
    }
  };

  if ((src.length & 1) === 0 && src.length >= 64) {
    const samples = src.length >> 1;
    const evenFrames = (src.length & 3) === 0;
    const frames = evenFrames ? src.length >> 2 : samples;

    // Mono / sequential samples
    {
      const x = loadSamples(src, samples, 1, 0);
      for (let seat = 0; seat < 4; seat++) {
        const rc = new RangeEncoder();
        encodePcmChannel(rc, x, seat);
        tryCand(0x80 | seat, rc.finish());
      }
    }

    if (evenFrames && frames >= 32) {
      const L = loadSamples(src, frames, 2, 0);
      const R = loadSamples(src, frames, 2, 1);
      for (let front = 0; front < 2; front++) {
        const c0 = new Int32Array(frames);
        const c1 = new Int32Array(frames);
        for (let i = 0; i < frames; i++) {
          if (front === 1) {
            const s = L[i]! - R[i]!;
            c0[i] = R[i]! + (s >> 1);
            c1[i] = s;
          } else {
            c0[i] = L[i]!;
            c1[i] = R[i]!;
          }
        }
        for (let seat = 0; seat < 4; seat++) {
          const rc = new RangeEncoder();
          encodePcmChannel(rc, c0, seat);
          encodePcmChannel(rc, c1, seat);
          tryCand(0x80 | (front << 4) | seat | 0x40, rc.finish());
        }
      }

      // Planar: first half then second half (ShinWav layout)
      const half = frames;
      const p0 = loadSamples(src, half, 1, 0);
      const p1 = new Int32Array(half);
      for (let i = 0; i < half; i++) p1[i] = readI16(src, (half + i) * 2);
      for (let seat = 0; seat < 4; seat++) {
        const rc = new RangeEncoder();
        encodePcmChannel(rc, p0, seat);
        encodePcmChannel(rc, p1, seat);
        tryCand(0x80 | (2 << 4) | seat | 0x40, rc.finish());
      }
    }
  }

  for (let seat = 0; seat < 4; seat++) {
    tryCand(seat, encodeBytesSeat(src, seat));
  }

  if (!best) return null;
  best[0] = bestMode;
  return best;
}

export function decodeSeatA(packed: Uint8Array, size: number): Uint8Array {
  if (packed.length < 1) throw new Error("ResZ range seat is truncated.");
  const mode = packed[0]!;
  const body = packed.subarray(1);
  if (mode & 0x80) {
    if ((size & 1) !== 0) throw new Error("ResZ range PCM seat has an odd size.");
    const front = (mode >> 4) & 3;
    const seat = mode & 15;
    const stereo = (mode & 0x40) !== 0;
    const rc = new RangeDecoder(body);
    const out = new Uint8Array(size);
    if (!stereo) {
      const n = size >> 1;
      const x = decodePcmChannel(rc, n, seat);
      for (let i = 0; i < n; i++) writeI16(out, i * 2, x[i]!);
      return out;
    }
    if ((size & 3) !== 0) throw new Error("ResZ range stereo seat size is not a whole frame.");
    const frames = size >> 2;
    const c0 = decodePcmChannel(rc, frames, seat);
    const c1 = decodePcmChannel(rc, frames, seat);
    if (front === 2) {
      for (let i = 0; i < frames; i++) {
        writeI16(out, i * 2, c0[i]!);
        writeI16(out, (frames + i) * 2, c1[i]!);
      }
      return out;
    }
    for (let i = 0; i < frames; i++) {
      let l = c0[i]!;
      let r = c1[i]!;
      if (front === 1) {
        const m = c0[i]!;
        const s = c1[i]!;
        r = m - (s >> 1);
        l = r + s;
      }
      writeI16(out, i * 4, l);
      writeI16(out, i * 4 + 2, r);
    }
    return out;
  }
  return decodeBytesSeat(body, size, mode & 3);
}
