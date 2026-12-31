//! Integer range coder and residual model. Matches src/rc.ts.

#[derive(Clone)]
pub struct BitModel {
    pub p: u16,
}

impl BitModel {
    pub fn new() -> Self {
        Self { p: 2048 }
    }
    pub fn update(&mut self, bit: i32, rate: u32) {
        if bit != 0 {
            self.p += (4096 - self.p) >> rate;
        } else {
            self.p -= self.p >> rate;
        }
        if self.p < 1 {
            self.p = 1;
        }
        if self.p > 4095 {
            self.p = 4095;
        }
    }
}

pub struct RangeEncoder {
    low: u32,
    high: u32,
    out: Vec<u8>,
}

impl RangeEncoder {
    pub fn new() -> Self {
        Self {
            low: 0,
            high: 0xffff_ffff,
            out: Vec::new(),
        }
    }

    pub fn encode(&mut self, p: u32, bit: i32) {
        let span = self.high.wrapping_sub(self.low);
        let mid = self.low.wrapping_add(((span as u64 * p as u64) / 4096) as u32);
        if bit != 0 {
            self.high = mid;
        } else {
            self.low = mid.wrapping_add(1);
        }
        while (self.low ^ self.high) < 0x0100_0000 {
            self.out.push((self.high >> 24) as u8);
            self.low <<= 8;
            self.high = (self.high << 8) | 0xff;
        }
    }

    pub fn finish(mut self) -> Vec<u8> {
        for _ in 0..4 {
            self.out.push((self.high >> 24) as u8);
            self.high <<= 8;
        }
        self.out
    }
}

pub struct RangeDecoder<'a> {
    low: u32,
    high: u32,
    code: u32,
    data: &'a [u8],
    pos: usize,
}

impl<'a> RangeDecoder<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        let mut d = Self {
            low: 0,
            high: 0xffff_ffff,
            code: 0,
            data,
            pos: 0,
        };
        for _ in 0..4 {
            let b = if d.pos < d.data.len() {
                let v = d.data[d.pos];
                d.pos += 1;
                v
            } else {
                0
            };
            d.code = (d.code << 8) | b as u32;
        }
        d
    }

    pub fn decode(&mut self, p: u32) -> i32 {
        let span = self.high.wrapping_sub(self.low);
        let mid = self.low.wrapping_add(((span as u64 * p as u64) / 4096) as u32);
        let bit = if self.code <= mid { 1 } else { 0 };
        if bit != 0 {
            self.high = mid;
        } else {
            self.low = mid.wrapping_add(1);
        }
        while (self.low ^ self.high) < 0x0100_0000 {
            self.low <<= 8;
            self.high = (self.high << 8) | 0xff;
            let b = if self.pos < self.data.len() {
                let v = self.data[self.pos];
                self.pos += 1;
                v
            } else {
                0
            };
            self.code = (self.code << 8) | b as u32;
        }
        bit
    }
}

pub struct ResidualModel {
    is_zero: Vec<BitModel>,
    unary: Vec<Vec<BitModel>>,
    mant0: Vec<Vec<BitModel>>,
    mant1: Vec<Vec<BitModel>>,
}

impl ResidualModel {
    pub const NCTX: usize = 16;
    pub const MAXK: usize = 22;

    pub fn new() -> Self {
        Self {
            is_zero: vec![BitModel::new(); Self::NCTX],
            unary: vec![vec![BitModel::new(); Self::MAXK]; Self::NCTX],
            mant0: vec![vec![BitModel::new(); Self::MAXK]; Self::NCTX],
            mant1: vec![vec![BitModel::new(); Self::MAXK]; Self::NCTX],
        }
    }

    pub fn mag_ctx(avg_mag: u32) -> usize {
        let mut c = 0usize;
        let mut v = avg_mag;
        while v > 0 && c < Self::NCTX - 1 {
            v >>= 1;
            c += 1;
        }
        c
    }

    pub fn encode(&mut self, rc: &mut RangeEncoder, r: i32, ctx: usize) {
        let u = if r >= 0 {
            (r as u32) << 1
        } else {
            (((-r) as u32) << 1).wrapping_sub(1)
        };
        if u == 0 {
            rc.encode(self.is_zero[ctx].p as u32, 1);
            self.is_zero[ctx].update(1, 5);
            return;
        }
        rc.encode(self.is_zero[ctx].p as u32, 0);
        self.is_zero[ctx].update(0, 5);
        let mut k = 31 - u.leading_zeros() as usize;
        if k >= Self::MAXK {
            k = Self::MAXK - 1;
        }
        for i in 0..k {
            rc.encode(self.unary[ctx][i].p as u32, 1);
            self.unary[ctx][i].update(1, 5);
        }
        rc.encode(self.unary[ctx][k].p as u32, 0);
        self.unary[ctx][k].update(0, 5);
        if k >= 1 {
            let b0 = ((u >> (k - 1)) & 1) as i32;
            rc.encode(self.mant0[ctx][k].p as u32, b0);
            self.mant0[ctx][k].update(b0, 5);
        }
        if k >= 2 {
            let b1 = ((u >> (k - 2)) & 1) as i32;
            rc.encode(self.mant1[ctx][k].p as u32, b1);
            self.mant1[ctx][k].update(b1, 5);
        }
        let mut i = k as i32 - 3;
        while i >= 0 {
            rc.encode(2048, ((u >> i) & 1) as i32);
            i -= 1;
        }
    }

    pub fn decode(&mut self, rc: &mut RangeDecoder, ctx: usize) -> i32 {
        let z = rc.decode(self.is_zero[ctx].p as u32);
        self.is_zero[ctx].update(z, 5);
        if z != 0 {
            return 0;
        }
        let mut k = 0usize;
        while k < Self::MAXK - 1 {
            let b = rc.decode(self.unary[ctx][k].p as u32);
            self.unary[ctx][k].update(b, 5);
            if b == 0 {
                break;
            }
            k += 1;
        }
        let mut u = 1u32 << k;
        if k >= 1 {
            let b0 = rc.decode(self.mant0[ctx][k].p as u32);
            self.mant0[ctx][k].update(b0, 5);
            u |= (b0 as u32) << (k - 1);
        }
        if k >= 2 {
            let b1 = rc.decode(self.mant1[ctx][k].p as u32);
            self.mant1[ctx][k].update(b1, 5);
            u |= (b1 as u32) << (k - 2);
        }
        let mut i = k as i32 - 3;
        while i >= 0 {
            u |= (rc.decode(2048) as u32) << i;
            i -= 1;
        }
        if u & 1 != 0 {
            -(((u + 1) >> 1) as i32)
        } else {
            (u >> 1) as i32
        }
    }
}

pub fn read_i16(src: &[u8], i: usize) -> i32 {
    let u = src[i] as u32 | ((src[i + 1] as u32) << 8);
    if u >= 0x8000 {
        u as i32 - 0x10000
    } else {
        u as i32
    }
}

pub fn write_i16(dst: &mut [u8], i: usize, s: i32) {
    let u = (s as u32) & 0xffff;
    dst[i] = (u & 255) as u8;
    dst[i + 1] = ((u >> 8) & 255) as u8;
}

pub fn sar(n: i64, s: u32) -> i64 {
    n.div_euclid(1i64 << s)
}

pub fn as_i32(n: i64) -> i32 {
    n as i32
}
