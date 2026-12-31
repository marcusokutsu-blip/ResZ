/**
 * Seat 17: 2D MED / LOCO-I predictor with a reversible G, R−G, B−G
 * colour transform and the adaptive range coder (sandbox proto D).
 * Applies to 8-bit P5/P6 PNM. Exact restore.
 */

import { RangeDecoder, RangeEncoder, ResidualModel } from "./rc.ts";

export type PnmInfo = {
  ok: boolean;
  channels: number;
  width: number;
  height: number;
  maxval: number;
  hdrLen: number;
};

export function parsePnm(buf: Uint8Array): PnmInfo {
  const fail: PnmInfo = { ok: false, channels: 0, width: 0, height: 0, maxval: 0, hdrLen: 0 };
  if (buf.length < 10 || buf[0] !== 0x50 || (buf[1] !== 0x35 && buf[1] !== 0x36)) return fail;
  const channels = buf[1] === 0x35 ? 1 : 3;
  let i = 2;
  const skipWs = () => {
    while (i < buf.length) {
      if (buf[i] === 0x23) {
        while (i < buf.length && buf[i] !== 0x0a) i++;
      } else if (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0d || buf[i] === 0x0a) i++;
      else break;
    }
  };
  const readInt = () => {
    skipWs();
    let v = 0;
    let any = false;
    while (i < buf.length && buf[i]! >= 0x30 && buf[i]! <= 0x39) {
      v = v * 10 + (buf[i]! - 0x30);
      i++;
      any = true;
    }
    return any ? v : 0;
  };
  const width = readInt();
  const height = readInt();
  const maxval = readInt();
  if (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0d || buf[i] === 0x0a)) i++;
  const hdrLen = i;
  if (width > 0 && height > 0 && maxval === 255 && buf.length === hdrLen + width * height * channels) {
    return { ok: true, channels, width, height, maxval, hdrLen };
  }
  return fail;
}

function medPred(W: number, N: number, NW: number): number {
  const mx = W > N ? W : N;
  const mn = W < N ? W : N;
  if (NW >= mx) return mn;
  if (NW <= mn) return mx;
  return W + N - NW;
}

function encodePlane(rc: RangeEncoder, img: Int32Array, w: number, h: number): void {
  const rm = new ResidualModel();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const W = x > 0 ? img[y * w + x - 1]! : 0;
      const N = y > 0 ? img[(y - 1) * w + x]! : W;
      const NW = x > 0 && y > 0 ? img[(y - 1) * w + x - 1]! : N;
      const NE = x + 1 < w && y > 0 ? img[(y - 1) * w + x + 1]! : N;
      const pred = medPred(W, N, NW);
      const grad = Math.abs(W - NW) + Math.abs(N - NW) + Math.abs(NE - N);
      const ctx = ResidualModel.magCtx(grad >> 1);
      rm.encode(rc, img[y * w + x]! - pred, ctx);
    }
  }
}

function decodePlane(rc: RangeDecoder, w: number, h: number): Int32Array {
  const rm = new ResidualModel();
  const img = new Int32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const W = x > 0 ? img[y * w + x - 1]! : 0;
      const N = y > 0 ? img[(y - 1) * w + x]! : W;
      const NW = x > 0 && y > 0 ? img[(y - 1) * w + x - 1]! : N;
      const NE = x + 1 < w && y > 0 ? img[(y - 1) * w + x + 1]! : N;
      const pred = medPred(W, N, NW);
      const grad = Math.abs(W - NW) + Math.abs(N - NW) + Math.abs(NE - N);
      const ctx = ResidualModel.magCtx(grad >> 1);
      const r = rm.decode(rc, ctx);
      img[y * w + x] = pred + r;
    }
  }
  return img;
}

function push32(out: number[], v: number): void {
  out.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255);
}

function u32(buf: Uint8Array, o: number): number {
  return (buf[o]! | (buf[o + 1]! << 8) | (buf[o + 2]! << 16) | (buf[o + 3]! << 24)) >>> 0;
}

export function encodeSeatD(src: Uint8Array): Uint8Array | null {
  const p = parsePnm(src);
  if (!p.ok) return null;
  const npix = p.width * p.height;
  let best: Uint8Array | null = null;
  let bestCt = 0;
  const nct = p.channels === 3 ? 2 : 1;
  for (let ct = 0; ct < nct; ct++) {
    const rc = new RangeEncoder();
    if (p.channels === 1) {
      const pl = new Int32Array(npix);
      for (let i = 0; i < npix; i++) pl[i] = src[p.hdrLen + i]!;
      encodePlane(rc, pl, p.width, p.height);
    } else {
      const c0 = new Int32Array(npix);
      const c1 = new Int32Array(npix);
      const c2 = new Int32Array(npix);
      for (let i = 0; i < npix; i++) {
        const R = src[p.hdrLen + 3 * i]!;
        const G = src[p.hdrLen + 3 * i + 1]!;
        const B = src[p.hdrLen + 3 * i + 2]!;
        if (ct === 1) {
          c0[i] = G;
          c1[i] = R - G;
          c2[i] = B - G;
        } else {
          c0[i] = R;
          c1[i] = G;
          c2[i] = B;
        }
      }
      encodePlane(rc, c0, p.width, p.height);
      encodePlane(rc, c1, p.width, p.height);
      encodePlane(rc, c2, p.width, p.height);
    }
    const body = rc.finish();
    if (!best || body.length < best.length) {
      best = body;
      bestCt = ct;
    }
  }
  if (!best) return null;
  const head: number[] = [];
  head.push(bestCt, p.channels);
  push32(head, p.width);
  push32(head, p.height);
  push32(head, p.hdrLen);
  const out = new Uint8Array(14 + p.hdrLen + best.length);
  out.set(head, 0);
  out.set(src.subarray(0, p.hdrLen), 14);
  out.set(best, 14 + p.hdrLen);
  return out;
}

export function decodeSeatD(packed: Uint8Array, size: number): Uint8Array {
  if (packed.length < 14) throw new Error("ResZ MED seat is truncated.");
  const ct = packed[0]!;
  const ch = packed[1]!;
  const w = u32(packed, 2);
  const h = u32(packed, 6);
  const hdrLen = u32(packed, 10);
  if (ch !== 1 && ch !== 3) throw new Error("ResZ MED seat has a bad channel count.");
  if (14 + hdrLen > packed.length) throw new Error("ResZ MED seat is truncated.");
  const hdr = packed.subarray(14, 14 + hdrLen);
  const rc = new RangeDecoder(packed.subarray(14 + hdrLen));
  const npix = w * h;
  if (hdrLen + npix * ch !== size) throw new Error("ResZ MED seat size mismatch.");
  const out = new Uint8Array(size);
  out.set(hdr, 0);
  if (ch === 1) {
    const pl = decodePlane(rc, w, h);
    for (let i = 0; i < npix; i++) out[hdrLen + i] = pl[i]! & 255;
  } else {
    const c0 = decodePlane(rc, w, h);
    const c1 = decodePlane(rc, w, h);
    const c2 = decodePlane(rc, w, h);
    for (let i = 0; i < npix; i++) {
      let R: number, G: number, B: number;
      if (ct === 1) {
        G = c0[i]!;
        R = c1[i]! + G;
        B = c2[i]! + G;
      } else {
        R = c0[i]!;
        G = c1[i]!;
        B = c2[i]!;
      }
      out[hdrLen + 3 * i] = R & 255;
      out[hdrLen + 3 * i + 1] = G & 255;
      out[hdrLen + 3 * i + 2] = B & 255;
    }
  }
  return out;
}
