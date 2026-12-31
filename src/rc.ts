/**
 * Integer range coder and residual models for ResZ 0.3 seats.
 * All coder arithmetic is uint32 / integer. No floating point.
 */

export class BitModel {
  p = 2048; // 1..4095

  update(bit: number, rate = 5): void {
    if (bit) this.p += (4096 - this.p) >> rate;
    else this.p -= this.p >> rate;
    if (this.p < 1) this.p = 1;
    if (this.p > 4095) this.p = 4095;
  }
}

export class RangeEncoder {
  low = 0;
  high = 0xffffffff;
  private buf = new Uint8Array(256);
  private n = 0;

  private push(b: number): void {
    if (this.n >= this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.n++] = b & 255;
  }

  encode(p: number, bit: number): void {
    const span = (this.high - this.low) >>> 0;
    const mid = (this.low + Math.floor((span * p) / 4096)) >>> 0;
    if (bit) this.high = mid;
    else this.low = (mid + 1) >>> 0;
    while ((((this.low ^ this.high) >>> 0) < 0x01000000) >>> 0) {
      this.push(this.high >>> 24);
      this.low = (this.low << 8) >>> 0;
      this.high = (((this.high << 8) >>> 0) | 0xff) >>> 0;
    }
  }

  finish(): Uint8Array {
    for (let i = 0; i < 4; i++) {
      this.push(this.high >>> 24);
      this.high = (this.high << 8) >>> 0;
    }
    return this.buf.slice(0, this.n);
  }
}

export class RangeDecoder {
  low = 0;
  high = 0xffffffff;
  code = 0;
  private pos = 0;
  private data: Uint8Array;
  private size: number;

  constructor(data: Uint8Array, size = data.length) {
    this.data = data;
    this.size = size;
    for (let i = 0; i < 4; i++) {
      this.code = ((this.code << 8) | (this.pos < this.size ? this.data[this.pos++]! : 0)) >>> 0;
    }
  }

  decode(p: number): number {
    const span = (this.high - this.low) >>> 0;
    const mid = (this.low + Math.floor((span * p) / 4096)) >>> 0;
    const bit = this.code <= mid ? 1 : 0;
    if (bit) this.high = mid;
    else this.low = (mid + 1) >>> 0;
    while ((((this.low ^ this.high) >>> 0) < 0x01000000) >>> 0) {
      this.low = (this.low << 8) >>> 0;
      this.high = (((this.high << 8) >>> 0) | 0xff) >>> 0;
      this.code = ((this.code << 8) | (this.pos < this.size ? this.data[this.pos++]! : 0)) >>> 0;
    }
    return bit;
  }
}

function clz32(u: number): number {
  return Math.clz32(u >>> 0);
}

/** Adaptive signed residual coder: zigzag + Elias-gamma-style bits. */
export class ResidualModel {
  static readonly NCTX = 16;
  static readonly MAXK = 22;
  isZero: BitModel[] = Array.from({ length: ResidualModel.NCTX }, () => new BitModel());
  unary: BitModel[][] = Array.from({ length: ResidualModel.NCTX }, () =>
    Array.from({ length: ResidualModel.MAXK }, () => new BitModel()),
  );
  mant0: BitModel[][] = Array.from({ length: ResidualModel.NCTX }, () =>
    Array.from({ length: ResidualModel.MAXK }, () => new BitModel()),
  );
  mant1: BitModel[][] = Array.from({ length: ResidualModel.NCTX }, () =>
    Array.from({ length: ResidualModel.MAXK }, () => new BitModel()),
  );

  static magCtx(avgMag: number): number {
    let c = 0;
    let v = avgMag >>> 0;
    while (v > 0 && c < ResidualModel.NCTX - 1) {
      v >>>= 1;
      c++;
    }
    return c;
  }

  encode(rc: RangeEncoder, r: number, ctx: number): void {
    const u = r >= 0 ? ((r << 1) >>> 0) : ((((-r) << 1) - 1) >>> 0);
    if (u === 0) {
      rc.encode(this.isZero[ctx]!.p, 1);
      this.isZero[ctx]!.update(1, 5);
      return;
    }
    rc.encode(this.isZero[ctx]!.p, 0);
    this.isZero[ctx]!.update(0, 5);

    let k = 31 - clz32(u);
    if (k >= ResidualModel.MAXK) k = ResidualModel.MAXK - 1;
    for (let i = 0; i < k; i++) {
      rc.encode(this.unary[ctx]![i]!.p, 1);
      this.unary[ctx]![i]!.update(1, 5);
    }
    rc.encode(this.unary[ctx]![k]!.p, 0);
    this.unary[ctx]![k]!.update(0, 5);

    if (k >= 1) {
      const b0 = (u >>> (k - 1)) & 1;
      rc.encode(this.mant0[ctx]![k]!.p, b0);
      this.mant0[ctx]![k]!.update(b0, 5);
    }
    if (k >= 2) {
      const b1 = (u >>> (k - 2)) & 1;
      rc.encode(this.mant1[ctx]![k]!.p, b1);
      this.mant1[ctx]![k]!.update(b1, 5);
    }
    for (let i = k - 3; i >= 0; i--) {
      rc.encode(2048, (u >>> i) & 1);
    }
  }

  decode(rc: RangeDecoder, ctx: number): number {
    const z = rc.decode(this.isZero[ctx]!.p);
    this.isZero[ctx]!.update(z, 5);
    if (z) return 0;

    let k = 0;
    while (k < ResidualModel.MAXK - 1) {
      const b = rc.decode(this.unary[ctx]![k]!.p);
      this.unary[ctx]![k]!.update(b, 5);
      if (!b) break;
      k++;
    }
    let u = (1 << k) >>> 0;
    if (k >= 1) {
      const b0 = rc.decode(this.mant0[ctx]![k]!.p);
      this.mant0[ctx]![k]!.update(b0, 5);
      u |= (b0 << (k - 1)) >>> 0;
    }
    if (k >= 2) {
      const b1 = rc.decode(this.mant1[ctx]![k]!.p);
      this.mant1[ctx]![k]!.update(b1, 5);
      u |= (b1 << (k - 2)) >>> 0;
    }
    for (let i = k - 3; i >= 0; i--) {
      u |= (rc.decode(2048) << i) >>> 0;
    }
    return u & 1 ? -(((u + 1) >>> 1) | 0) : (u >>> 1) | 0;
  }
}

export function asInt32(n: number): number {
  return n | 0;
}

/** Arithmetic right shift for integers that may exceed 32 bits. */
export function sar(n: number, s: number): number {
  return Math.floor(n / 2 ** s);
}

export function readI16(src: Uint8Array, i: number): number {
  const u = src[i]! | (src[i + 1]! << 8);
  return u >= 0x8000 ? u - 0x10000 : u;
}

export function writeI16(dst: Uint8Array, i: number, s: number): void {
  const u = s & 0xffff;
  dst[i] = u & 255;
  dst[i + 1] = (u >>> 8) & 255;
}
