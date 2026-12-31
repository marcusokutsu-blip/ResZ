/**
 * LOSSY hybrid near-transparent audio (sandbox proto E).
 * Opt-in only. Never chosen by flash or tight.
 *
 * Quality figures (SNR, segmental SNR, Bark-band NMR) are objective
 * proxies, not a listening test.
 */

import { parseWav } from "./wav.ts";
import { RangeDecoder, RangeEncoder, ResidualModel, asInt32, readI16, sar, writeI16 } from "./rc.ts";

const BLK = 512;
const BANDS: [number, number][] = [
  [2, 4],
  [4, 6],
  [6, 9],
  [9, 13],
  [13, 18],
  [18, 25],
  [25, 34],
  [34, 46],
  [46, 62],
  [62, 84],
  [84, 112],
  [112, 148],
  [148, 175],
];
const ATH_DBFS = [-76, -80, -83, -85, -86, -86, -86, -85, -84, -82, -79, -74, -68];

function lround(x: number): number {
  return x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
}

function bandAthVar(j: number): number {
  return 0.5 * 32768 * 32768 * 10 ** (ATH_DBFS[j]! / 10);
}

function fft512(re: Float64Array, im: Float64Array): void {
  const N = 512;
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < N; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < len / 2; j++) {
        const uRe = re[i + j]!;
        const uIm = im[i + j]!;
        const vRe = re[i + j + len / 2]! * wRe - im[i + j + len / 2]! * wIm;
        const vIm = re[i + j + len / 2]! * wIm + im[i + j + len / 2]! * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + len / 2] = uRe - vRe;
        im[i + j + len / 2] = uIm - vIm;
        const nRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nRe;
      }
    }
  }
}

class SignLMS {
  w: Int32Array;
  hist: Int32Array;
  sgn: Int8Array;
  pos = 0;
  mask: number;
  taps: number;
  shift: number;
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
    for (let i = 0; i < this.taps; i++) acc += this.w[i]! * this.hist[(this.pos + i) & this.mask]!;
    return asInt32(sar(acc, this.shift));
  }
  update(err: number, val: number): void {
    if (err > 0) {
      for (let i = 0; i < this.taps; i++) this.w[i] = asInt32(this.w[i]! + this.sgn[(this.pos + i) & this.mask]!);
    } else if (err < 0) {
      for (let i = 0; i < this.taps; i++) this.w[i] = asInt32(this.w[i]! - this.sgn[(this.pos + i) & this.mask]!);
    }
    this.pos = (this.pos - 1) & this.mask;
    this.hist[this.pos] = val;
    this.sgn[this.pos] = val > 0 ? 1 : val < 0 ? -1 : 0;
  }
}

class ShiftedLadder {
  prev1 = 0;
  f256 = new SignLMS(256, 13);
  f32 = new SignLMS(32, 11);
  f16 = new SignLMS(16, 10);

  encodeQ(q: number, b: number): number {
    const p1 = this.f256.predict();
    const p2 = this.f32.predict();
    const p3 = this.f16.predict();
    const pred = this.prev1 + p1 + p2 + p3;
    const predQ = b === 0 ? pred : (pred + (1 << (b - 1))) >> b;
    const rq = q - predQ;
    const x = q << b;
    const r0 = x - this.prev1;
    this.prev1 = x;
    const r1 = r0 - p1;
    this.f256.update(r1, r0);
    const r2 = r1 - p2;
    this.f32.update(r2, r1);
    const r3 = r2 - p3;
    this.f16.update(r3, r2);
    return rq;
  }

  decodeQ(rq: number, b: number): number {
    const p1 = this.f256.predict();
    const p2 = this.f32.predict();
    const p3 = this.f16.predict();
    const pred = this.prev1 + p1 + p2 + p3;
    const predQ = b === 0 ? pred : (pred + (1 << (b - 1))) >> b;
    const q = rq + predQ;
    const x = q << b;
    const r0 = x - this.prev1;
    this.prev1 = x;
    const r1 = r0 - p1;
    this.f256.update(r1, r0);
    const r2 = r1 - p2;
    this.f32.update(r2, r1);
    const r3 = r2 - p3;
    this.f16.update(r3, r2);
    return q;
  }
}

export type HybridStats = {
  bytes: number;
  kbps: number;
  avgB: number;
  snr: number;
  segSnr: number;
  nmrMed: number;
  nmrP95: number;
  wav: Uint8Array;
};

function encodeMode(
  quant: Int32Array[],
  bShift: number[][],
  nf: number,
  ch: number,
  nblk: number,
  front: number,
): { body: Uint8Array; front: number } {
  const rc = new RangeEncoder();
  const lad0 = new ShiftedLadder();
  const lad1 = new ShiftedLadder();
  const rm0 = new ResidualModel();
  const rm1 = new ResidualModel();
  let avg0 = 64;
  let avg1 = 64;
  for (let blk = 0; blk < nblk; blk++) {
    const start = blk * BLK;
    const len = Math.min(BLK, nf - start);
    let b0 = bShift[0]![blk]!;
    let b1 = ch === 2 ? bShift[1]![blk]! : 0;
    if (ch === 2 && front === 1) {
      const bm = b0 < b1 ? b0 : b1;
      b0 = b1 = bm;
    }
    for (let k = 3; k >= 0; k--) rc.encode(2048, (b0 >> k) & 1);
    if (ch === 2 && front === 0) {
      for (let k = 3; k >= 0; k--) rc.encode(2048, (b1 >> k) & 1);
    }
    for (let i = 0; i < len; i++) {
      const idx = start + i;
      let q0 = quant[0]![idx]!;
      let q1 = ch === 2 ? quant[1]![idx]! : 0;
      if (ch === 2 && front === 1) {
        const l = (quant[0]![idx]! << bShift[0]![blk]!) >> b0;
        const r = (quant[1]![idx]! << bShift[1]![blk]!) >> b0;
        const s = l - r;
        q0 = r + (s >> 1);
        q1 = s;
      }
      const r0 = lad0.encodeQ(q0, b0);
      rm0.encode(rc, r0, ResidualModel.magCtx(avg0 >> 4));
      avg0 = avg0 - (avg0 >> 4) + Math.abs(r0);
      if (ch === 2) {
        const r1 = lad1.encodeQ(q1, b1);
        rm1.encode(rc, r1, ResidualModel.magCtx(avg1 >> 4));
        avg1 = avg1 - (avg1 >> 4) + Math.abs(r1);
      }
    }
  }
  return { body: rc.finish(), front };
}

export function encodeHybridWav(src: Uint8Array, marginDb = 24): { packed: Uint8Array; stats: HybridStats } {
  const wav = parseWav(src);
  if (!wav || wav.bitsPerSample !== 16 || (wav.channels !== 1 && wav.channels !== 2)) {
    throw new Error("Hybrid LOSSY mode needs a 16-bit PCM WAV (mono or stereo).");
  }
  const ch = wav.channels;
  const nf = Math.floor(wav.dataSize / (2 * ch));
  const orig: Int32Array[] = [new Int32Array(nf), new Int32Array(nf)];
  for (let i = 0; i < nf; i++) {
    const o = wav.dataOffset + i * 2 * ch;
    orig[0]![i] = readI16(src, o);
    if (ch === 2) orig[1]![i] = readI16(src, o + 2);
  }

  const hann = new Float64Array(BLK);
  let hannPow = 0;
  for (let i = 0; i < BLK; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (BLK - 1)));
    hannPow += hann[i]! * hann[i]!;
  }

  const nblk = Math.ceil(nf / BLK) || 1;
  const bShift: number[][] = [new Array(nblk).fill(0), new Array(nblk).fill(0)];
  const quant: Int32Array[] = [new Int32Array(nf), new Int32Array(nf)];
  const marginLin = 10 ** (-marginDb / 10);
  let totalSig = 0;
  let totalErr = 0;
  let segSnrSum = 0;
  let segSnrCnt = 0;
  const nmrList: number[] = [];
  let sumB = 0;
  let cntB = 0;
  const fftSigRe = new Float64Array(BLK);
  const fftSigIm = new Float64Array(BLK);
  const fftErrRe = new Float64Array(BLK);
  const fftErrIm = new Float64Array(BLK);

  for (let blk = 0; blk < nblk; blk++) {
    const start = blk * BLK;
    const len = Math.min(BLK, nf - start);
    for (let c = 0; c < ch; c++) {
      for (let i = 0; i < BLK; i++) {
        const s = i < len ? orig[c]![start + i]! : 0;
        fftSigRe[i] = s * hann[i]!;
        fftSigIm[i] = 0;
      }
      fft512(fftSigRe, fftSigIm);
      const Sbin = new Float64Array(BANDS.length);
      let tMin = 1e30;
      for (let j = 0; j < BANDS.length; j++) {
        let psum = 0;
        const cnt = BANDS[j]![1] - BANDS[j]![0];
        for (let k = BANDS[j]![0]; k < BANDS[j]![1]; k++) {
          psum += fftSigRe[k]! * fftSigRe[k]! + fftSigIm[k]! * fftSigIm[k]!;
        }
        Sbin[j] = psum / cnt / hannPow;
        const maskJ = Math.max(Sbin[j]! * marginLin, bandAthVar(j));
        if (maskJ < tMin) tMin = maskJ;
      }
      let bestB = 0;
      for (let b = 1; b <= 8; b++) {
        const qvar = 2 ** (2 * b) / 12;
        if (qvar <= tMin) bestB = b;
        else break;
      }
      bShift[c]![blk] = bestB;
      sumB += bestB;
      cntB++;

      let bSig = 0;
      let bErr = 0;
      for (let i = 0; i < BLK; i++) {
        if (i < len) {
          const x = orig[c]![start + i]!;
          let q = bestB === 0 ? x : lround(x / (1 << bestB));
          let xq = q << bestB;
          if (xq > 32767) {
            q--;
            xq = q << bestB;
          }
          if (xq < -32768) {
            q++;
            xq = q << bestB;
          }
          quant[c]![start + i] = q;
          const e = x - xq;
          bSig += x * x;
          bErr += e * e;
          fftErrRe[i] = e * hann[i]!;
          fftErrIm[i] = 0;
        } else {
          fftErrRe[i] = 0;
          fftErrIm[i] = 0;
        }
      }
      totalSig += bSig;
      totalErr += bErr;
      if (bSig > 1e5 && bErr > 0) {
        segSnrSum += 10 * Math.log10(bSig / bErr);
        segSnrCnt++;
      }
      fft512(fftErrRe, fftErrIm);
      let maxNmr = -120;
      for (let j = 0; j < BANDS.length; j++) {
        let nsum = 0;
        const cnt = BANDS[j]![1] - BANDS[j]![0];
        for (let k = BANDS[j]![0]; k < BANDS[j]![1]; k++) {
          nsum += fftErrRe[k]! * fftErrRe[k]! + fftErrIm[k]! * fftErrIm[k]!;
        }
        const Nbin = nsum / cnt / hannPow;
        const nmr = 10 * Math.log10((Nbin + 1e-12) / (Sbin[j]! + bandAthVar(j)));
        if (nmr > maxNmr) maxNmr = nmr;
      }
      nmrList.push(maxNmr);
    }
  }

  let best = encodeMode(quant, bShift, nf, ch, nblk, 0);
  if (ch === 2) {
    const ms = encodeMode(quant, bShift, nf, ch, nblk, 1);
    if (ms.body.length < best.body.length) best = ms;
  }

  const header = src.subarray(0, wav.dataOffset);
  const tail = src.subarray(wav.dataOffset + wav.dataSize);
  const packed = new Uint8Array(16 + header.length + tail.length + best.body.length);
  packed[0] = best.front;
  packed[1] = ch;
  packed[2] = marginDb & 255;
  const view = new DataView(packed.buffer);
  view.setUint32(4, header.length, true);
  view.setUint32(8, tail.length, true);
  view.setUint32(12, nf, true);
  packed.set(header, 16);
  packed.set(tail, 16 + header.length);
  packed.set(best.body, 16 + header.length + tail.length);

  const lossy = new Uint8Array(src.length);
  lossy.set(src);
  for (let blk = 0; blk < nblk; blk++) {
    const start = blk * BLK;
    const len = Math.min(BLK, nf - start);
    for (let i = 0; i < len; i++) {
      const idx = start + i;
      const o = wav.dataOffset + idx * 2 * ch;
      writeI16(lossy, o, quant[0]![idx]! << bShift[0]![blk]!);
      if (ch === 2) writeI16(lossy, o + 2, quant[1]![idx]! << bShift[1]![blk]!);
    }
  }

  const dur = nf / wav.sampleRate;
  nmrList.sort((a, b) => a - b);
  const stats: HybridStats = {
    bytes: packed.length,
    kbps: dur > 0 ? (packed.length * 8) / (dur * 1000) : 0,
    avgB: cntB ? sumB / cntB : 0,
    snr: totalErr > 0 ? 10 * Math.log10(totalSig / totalErr) : 999,
    segSnr: segSnrCnt ? segSnrSum / segSnrCnt : 999,
    nmrMed: nmrList[Math.floor(nmrList.length / 2)] ?? 0,
    nmrP95: nmrList[Math.floor((nmrList.length * 95) / 100)] ?? 0,
    wav: lossy,
  };
  return { packed, stats };
}

export function decodeHybridWav(packed: Uint8Array): Uint8Array {
  if (packed.length < 16) throw new Error("ResZ hybrid pack is truncated.");
  const front = packed[0]!;
  const ch = packed[1]!;
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const hdrLen = view.getUint32(4, true);
  const tailLen = view.getUint32(8, true);
  const nf = view.getUint32(12, true);
  if (ch !== 1 && ch !== 2) throw new Error("ResZ hybrid channel count is invalid.");
  if (16 + hdrLen + tailLen > packed.length) throw new Error("ResZ hybrid pack is truncated.");
  const header = packed.subarray(16, 16 + hdrLen);
  const tail = packed.subarray(16 + hdrLen, 16 + hdrLen + tailLen);
  const rc = new RangeDecoder(packed.subarray(16 + hdrLen + tailLen));
  const nblk = Math.ceil(nf / BLK) || 1;
  const lad0 = new ShiftedLadder();
  const lad1 = new ShiftedLadder();
  const rm0 = new ResidualModel();
  const rm1 = new ResidualModel();
  let avg0 = 64;
  let avg1 = 64;
  const L = new Int32Array(nf);
  const R = new Int32Array(nf);

  for (let blk = 0; blk < nblk; blk++) {
    const start = blk * BLK;
    const len = Math.min(BLK, nf - start);
    let b0 = 0;
    for (let k = 3; k >= 0; k--) b0 = (b0 << 1) | rc.decode(2048);
    let b1 = 0;
    if (ch === 2 && front === 0) {
      for (let k = 3; k >= 0; k--) b1 = (b1 << 1) | rc.decode(2048);
    } else if (ch === 2) {
      b1 = b0;
    }
    for (let i = 0; i < len; i++) {
      const idx = start + i;
      const r0 = rm0.decode(rc, ResidualModel.magCtx(avg0 >> 4));
      avg0 = avg0 - (avg0 >> 4) + Math.abs(r0);
      let q0 = lad0.decodeQ(r0, b0);
      let q1 = 0;
      if (ch === 2) {
        const r1 = rm1.decode(rc, ResidualModel.magCtx(avg1 >> 4));
        avg1 = avg1 - (avg1 >> 4) + Math.abs(r1);
        q1 = lad1.decodeQ(r1, b1);
      }
      if (ch === 2 && front === 1) {
        const m = q0;
        const s = q1;
        const r = m - (s >> 1);
        const l = r + s;
        L[idx] = l << b0;
        R[idx] = r << b0;
      } else {
        L[idx] = q0 << b0;
        if (ch === 2) R[idx] = q1 << b1;
      }
    }
  }

  const out = new Uint8Array(hdrLen + nf * 2 * ch + tailLen);
  out.set(header, 0);
  for (let i = 0; i < nf; i++) {
    writeI16(out, hdrLen + i * 2 * ch, L[i]!);
    if (ch === 2) writeI16(out, hdrLen + i * 2 * ch + 2, R[i]!);
  }
  out.set(tail, hdrLen + nf * 2 * ch);
  return out;
}
