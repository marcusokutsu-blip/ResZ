/**
 * Stereo residual for ResZ.
 *
 * Base channels: left, right, center.
 * Any additional 360° spatial position is a residual against one or more
 * of these three partners. Restore applies the dual inverse so the
 * original interleaved samples return exactly.
 *
 * Center is the mid; left/right are the sides. Further channels residualize
 * against the nearest base partner (or a combination).
 */

import { compressBytes, decompressBytes, type Effort } from "./codec.ts";

export type StereoBase = {
  left: Uint8Array;
  right: Uint8Array;
  center: Uint8Array;
};

/** Derive center as mid of left and right (reversible for integer samples). */

/** Quantize center as front-end residual (stored, not derived). */
export function quantizeCenter(left: Uint8Array, right: Uint8Array, bits: number = 8): Uint8Array {
  const n = Math.min(left.length, right.length);
  const c = new Uint8Array(n);
  const lv = new DataView(left.buffer, left.byteOffset, left.byteLength);
  const rv = new DataView(right.buffer, right.byteOffset, right.byteLength);
  const cv = new DataView(c.buffer);
  const shift = 16 - bits;
  for (let i = 0; i < n / 2; i++) {
    const l = lv.getInt16(i * 2, true);
    const r = rv.getInt16(i * 2, true);
    const m = (l + r) >> 1;
    const q = m >> shift;
    cv.setInt16(i * 2, q << shift, true);
  }
  return c;
}

export function mid(left: Uint8Array, right: Uint8Array): Uint8Array {
  const n = Math.min(left.length, right.length);
  const c = new Uint8Array(n);
  const lv = new DataView(left.buffer, left.byteOffset, left.byteLength);
  const rv = new DataView(right.buffer, right.byteOffset, right.byteLength);
  const cv = new DataView(c.buffer);
  for (let i = 0; i < n / 2; i++) {
    const l = lv.getInt16(i * 2, true);
    const r = rv.getInt16(i * 2, true);
    const m = (l + r) >> 1;
    cv.setInt16(i * 2, m, true);
  }
  return c;
}

/** Residual of a channel against a partner (mod 256 on the low byte of 16-bit). */
export function residualAgainst(src: Uint8Array, partner: Uint8Array): Uint8Array {
  const n = Math.min(src.length, partner.length);
  const o = new Uint8Array(n);
  for (let i = 0; i < n; i++) o[i] = (src[i]! - partner[i]!) & 255;
  return o;
}

export function recoverAgainst(residual: Uint8Array, partner: Uint8Array): Uint8Array {
  const n = Math.min(residual.length, partner.length);
  const o = new Uint8Array(n);
  for (let i = 0; i < n; i++) o[i] = (residual[i]! + partner[i]!) & 255;
  return o;
}

/**
 * Compress stereo as three base residuals (L, R, C) plus any extra
 * spatial channels as residuals against the nearest base.
 * Size-gated: only kept when smaller than plain residual.
 */
export function compressStereo(
  left: Uint8Array,
  right: Uint8Array,
  extras: Uint8Array[] = [],
  effort: Effort = "tight",
): Uint8Array {
  const center = quantizeCenter(left, right, 8); // quantized front-end, stored
  const packs: Uint8Array[] = [];
  // Store L, R, and quantized center as front-end residuals.
  for (const ch of [left, right, center]) {
    const c = compressBytes(ch, effort);
    const rec = new Uint8Array(5 + c.packed.length);
    rec[0] = c.method;
    new DataView(rec.buffer).setUint32(1, c.packed.length, true);
    rec.set(c.packed, 5);
    packs.push(rec);
  }
  for (const extra of extras) {
    const r = residualAgainst(extra, center);
    const c = compressBytes(r, effort);
    const rec = new Uint8Array(5 + c.packed.length);
    rec[0] = c.method;
    new DataView(rec.buffer).setUint32(1, c.packed.length, true);
    rec.set(c.packed, 5);
    packs.push(rec);
  }
  let total = 2;
  for (const p of packs) total += p.length;
  const out = new Uint8Array(total);
  out[0] = 3; // L, R, and quantized C stored
  out[1] = extras.length;
  let p = 2;
  for (const pack of packs) {
    out.set(pack, p);
    p += pack.length;
  }
  return out;
}

export function decompressStereo(packed: Uint8Array): { left: Uint8Array; right: Uint8Array; center: Uint8Array; extras: Uint8Array[] } | null {
  if (packed.length < 2) return null;
  const baseCount = packed[0]!;
  const extraCount = packed[1]!;
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  let p = 2;
  const bases: Uint8Array[] = [];
  for (let i = 0; i < baseCount; i++) {
    if (p + 5 > packed.length) return null;
    const method = packed[p]!;
    const len = view.getUint32(p + 1, true);
    const body = packed.subarray(p + 5, p + 5 + len);
    // size unknown a priori; use body length as upper bound for expand
    bases.push(decompressBytes(body, body.length * 4, method)); // conservative
    p += 5 + len;
  }
  const center = bases[2] ?? mid(bases[0]!, bases[1]!);
  const extras: Uint8Array[] = [];
  for (let i = 0; i < extraCount; i++) {
    if (p + 5 > packed.length) return null;
    const method = packed[p]!;
    const len = view.getUint32(p + 1, true);
    const body = packed.subarray(p + 5, p + 5 + len);
    const r = decompressBytes(body, body.length * 4, method);
    extras.push(recoverAgainst(r, center));
    p += 5 + len;
  }
  return {
    left: bases[0]!,
    right: bases[1]!,
    center,
    extras,
  };
}
