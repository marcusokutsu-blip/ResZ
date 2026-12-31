use crate::rc::{RangeDecoder, RangeEncoder};
use crate::tables::{SQUASH, STRETCH};

fn stretch(p: u16) -> i32 {
    STRETCH[(p & 4095) as usize] as i32
}
fn squash(s: i32) -> u16 {
    if s < -2048 {
        SQUASH[0]
    } else if s > 2047 {
        SQUASH[4095]
    } else {
        SQUASH[(s + 2048) as usize]
    }
}

struct CtxTable {
    p: Vec<u16>,
    n: Vec<u8>,
}
impl CtxTable {
    fn new(size: usize) -> Self {
        Self {
            p: vec![2048; size],
            n: vec![0; size],
        }
    }
    fn update(&mut self, i: usize, bit: i32) {
        let n = self.n[i];
        let rate = if n < 4 {
            2
        } else if n < 16 {
            3
        } else if n < 64 {
            4
        } else {
            5
        };
        let mut p = self.p[i] as i32;
        if bit != 0 {
            p += (4096 - p) >> rate;
        } else {
            p -= p >> rate;
        }
        if p < 1 {
            p = 1;
        }
        if p > 4095 {
            p = 4095;
        }
        self.p[i] = p as u16;
        if n < 255 {
            self.n[i] = n + 1;
        }
    }
}

struct MatchModel {
    ht: Vec<u32>,
    buf: Vec<u8>,
    match_pos: usize,
    match_len: u32,
}
impl MatchModel {
    const HSIZE: usize = 1 << 20;
    fn new(reserve: usize) -> Self {
        Self {
            ht: vec![0xffff_ffff; Self::HSIZE],
            buf: Vec::with_capacity(reserve.max(16)),
            match_pos: 0,
            match_len: 0,
        }
    }
    fn hash4(a: u8, b: u8, c: u8, d: u8) -> usize {
        let h = (a as u32) | ((b as u32) << 8) | ((c as u32) << 16) | ((d as u32) << 24);
        ((h.wrapping_mul(2654435761) >> 12) as usize) & (Self::HSIZE - 1)
    }
    fn on_byte(&mut self, b: u8) {
        self.buf.push(b);
        let n = self.buf.len();
        if self.match_len > 0 {
            if self.match_pos < n - 1 && self.buf[self.match_pos] == b {
                self.match_pos += 1;
                if self.match_len < 255 {
                    self.match_len += 1;
                }
            } else {
                self.match_len = 0;
            }
        }
        if n >= 4 {
            let h = Self::hash4(self.buf[n - 4], self.buf[n - 3], self.buf[n - 2], self.buf[n - 1]);
            let prev = self.ht[h];
            self.ht[h] = n as u32;
            if self.match_len == 0 && prev != 0xffff_ffff && (prev as usize) < n {
                let prev = prev as usize;
                if prev >= 4
                    && self.buf[prev - 1] == self.buf[n - 1]
                    && self.buf[prev - 2] == self.buf[n - 2]
                    && self.buf[prev - 3] == self.buf[n - 3]
                    && self.buf[prev - 4] == self.buf[n - 4]
                {
                    self.match_pos = prev;
                    self.match_len = 4;
                }
            }
        }
    }
    fn predict(&self, c0: i32, bit_idx: i32) -> u16 {
        if self.match_len == 0 || self.match_pos >= self.buf.len() {
            return 2048;
        }
        let mb = self.buf[self.match_pos];
        let shift = 8 - bit_idx;
        if bit_idx > 0 && ((mb as i32) >> shift) != (c0 & ((1 << bit_idx) - 1)) {
            return 2048;
        }
        let pred_bit = ((mb as i32) >> (7 - bit_idx)) & 1;
        let conf = self.match_len.min(64) as i32;
        let delta = 2048 - (2048 / (conf + 1));
        let mut p = if pred_bit != 0 { 2048 + delta } else { 2048 - delta };
        if p < 4 {
            p = 4;
        }
        if p > 4092 {
            p = 4092;
        }
        p as u16
    }
}

fn mix32(mut x: u32) -> u32 {
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846ca68b);
    x ^= x >> 16;
    x
}

struct CmCodec {
    m0: CtxTable,
    m1: CtxTable,
    m2: CtxTable,
    m3: CtxTable,
    m4: CtxTable,
    mw: CtxTable,
    mm: MatchModel,
    w: Vec<i32>,
    sse: Vec<u16>,
    c1: u8,
    c2: u8,
    c3: u8,
    c4: u8,
    word_h: u32,
    i0: usize,
    i1: usize,
    i2: usize,
    i3: usize,
    i4: usize,
    iw: usize,
    xs: [i32; 7],
    p_mix: u16,
    sse_q: usize,
    sse_w: i32,
    mix_ctx: usize,
    c0_val: usize,
}

impl CmCodec {
    fn new(reserve: usize) -> Self {
        let mut sse = vec![0u16; 256 * 33];
        for i in 0..256 {
            for q in 0..=32 {
                let mut p = (q * 4096) / 32;
                if p < 1 {
                    p = 1;
                }
                if p > 4095 {
                    p = 4095;
                }
                sse[i * 33 + q] = p as u16;
            }
        }
        Self {
            m0: CtxTable::new(256),
            m1: CtxTable::new(65536),
            m2: CtxTable::new(1 << 20),
            m3: CtxTable::new(1 << 21),
            m4: CtxTable::new(1 << 21),
            mw: CtxTable::new(1 << 20),
            mm: MatchModel::new(reserve),
            w: vec![1024; 256 * 7],
            sse,
            c1: 0,
            c2: 0,
            c3: 0,
            c4: 0,
            word_h: 0,
            i0: 0,
            i1: 0,
            i2: 0,
            i3: 0,
            i4: 0,
            iw: 0,
            xs: [0; 7],
            p_mix: 2048,
            sse_q: 0,
            sse_w: 0,
            mix_ctx: 0,
            c0_val: 0,
        }
    }

    fn predict_bit(&mut self, c0: i32, bit_idx: i32) -> u16 {
        self.c0_val = c0 as usize;
        self.i0 = c0 as usize;
        self.i1 = ((self.c1 as usize) << 8) | c0 as usize;
        self.i2 = (mix32(((self.c2 as u32) << 16) | ((self.c1 as u32) << 8) | c0 as u32) & ((1 << 20) - 1)) as usize;
        self.i3 = (mix32(((self.c3 as u32) << 24) | ((self.c2 as u32) << 16) | ((self.c1 as u32) << 8) | c0 as u32)
            & ((1 << 21) - 1)) as usize;
        self.i4 = (mix32(
            mix32(((self.c4 as u32) << 24) | ((self.c3 as u32) << 16) | ((self.c2 as u32) << 8) | self.c1 as u32)
                ^ c0 as u32,
        ) & ((1 << 21) - 1)) as usize;
        self.iw = (mix32(self.word_h ^ ((c0 as u32) << 17)) & ((1 << 20) - 1)) as usize;
        self.xs[0] = stretch(self.m0.p[self.i0]);
        self.xs[1] = stretch(self.m1.p[self.i1]);
        self.xs[2] = stretch(self.m2.p[self.i2]);
        self.xs[3] = stretch(self.m3.p[self.i3]);
        self.xs[4] = stretch(self.m4.p[self.i4]);
        self.xs[5] = stretch(self.mw.p[self.iw]);
        self.xs[6] = stretch(self.mm.predict(c0, bit_idx));
        self.mix_ctx = self.c1 as usize;
        let base = self.mix_ctx * 7;
        let mut sum = 0i64;
        for j in 0..7 {
            sum += self.w[base + j] as i64 * self.xs[j] as i64;
        }
        let s = sum.div_euclid(4096) as i32;
        self.p_mix = squash(s);
        let sp = self.p_mix as i32 * 32;
        self.sse_q = (sp >> 12) as usize;
        self.sse_w = sp & 4095;
        let p0 = self.sse[c0 as usize * 33 + self.sse_q] as i32;
        let p1 = self.sse[c0 as usize * 33 + self.sse_q + 1] as i32;
        let interp = (p0 * (4096 - self.sse_w) + p1 * self.sse_w) >> 12;
        let mut pf = (interp * 3 + self.p_mix as i32) >> 2;
        if pf < 1 {
            pf = 1;
        }
        if pf > 4095 {
            pf = 4095;
        }
        pf as u16
    }

    fn update_bit(&mut self, bit: i32) {
        self.m0.update(self.i0, bit);
        self.m1.update(self.i1, bit);
        self.m2.update(self.i2, bit);
        self.m3.update(self.i3, bit);
        self.m4.update(self.i4, bit);
        self.mw.update(self.iw, bit);
        let err = (if bit != 0 { 4096 } else { 0 }) - self.p_mix as i32;
        let base = self.mix_ctx * 7;
        for j in 0..7 {
            let dw = ((err as i64 * self.xs[j] as i64).div_euclid(65536)) as i32;
            let mut w = self.w[base + j] + dw;
            if w < -32768 {
                w = -32768;
            }
            if w > 32767 {
                w = 32767;
            }
            self.w[base + j] = w;
        }
        let target = if bit != 0 { 4096 } else { 0 };
        let q = if self.sse_w >= 2048 { self.sse_q + 1 } else { self.sse_q };
        let idx = self.c0_val * 33 + q;
        let mut cur = self.sse[idx] as i32;
        cur += (target - cur) >> 5;
        if cur < 1 {
            cur = 1;
        }
        if cur > 4095 {
            cur = 4095;
        }
        self.sse[idx] = cur as u16;
    }

    fn finish_byte(&mut self, b: u8) {
        self.mm.on_byte(b);
        self.c4 = self.c3;
        self.c3 = self.c2;
        self.c2 = self.c1;
        self.c1 = b;
        let alnum = (b >= b'a' && b <= b'z') || (b >= b'A' && b <= b'Z') || (b >= b'0' && b <= b'9') || b == b'_';
        if alnum {
            self.word_h = self.word_h.wrapping_mul(131).wrapping_add((b | 32) as u32);
        } else {
            self.word_h = b as u32;
        }
    }
}

pub fn encode_seat_c(src: &[u8]) -> Vec<u8> {
    let mut cm = CmCodec::new(src.len());
    let mut rc = RangeEncoder::new();
    for &b in src {
        let mut c0 = 1i32;
        for bit_idx in 0..8 {
            let bit = ((b >> (7 - bit_idx)) & 1) as i32;
            let p = cm.predict_bit(c0, bit_idx);
            rc.encode(p as u32, bit);
            cm.update_bit(bit);
            c0 = (c0 << 1) | bit;
        }
        cm.finish_byte(b);
    }
    rc.finish()
}

pub fn decode_seat_c(packed: &[u8], size: usize) -> Vec<u8> {
    let mut cm = CmCodec::new(size);
    let mut rc = RangeDecoder::new(packed);
    let mut out = vec![0u8; size];
    for i in 0..size {
        let mut c0 = 1i32;
        for bit_idx in 0..8 {
            let p = cm.predict_bit(c0, bit_idx);
            let bit = rc.decode(p as u32);
            cm.update_bit(bit);
            c0 = (c0 << 1) | bit;
        }
        let b = (c0 & 255) as u8;
        out[i] = b;
        cm.finish_byte(b);
    }
    out
}
