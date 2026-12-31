use crate::rc::{as_i32, read_i16, sar, write_i16, RangeDecoder, RangeEncoder, ResidualModel};

struct SignLms {
    w: Vec<i32>,
    hist: Vec<i32>,
    sgn: Vec<i8>,
    pos: usize,
    taps: usize,
    shift: u32,
    mask: usize,
}

impl SignLms {
    fn new(taps: usize, shift: u32) -> Self {
        Self {
            w: vec![0; taps],
            hist: vec![0; taps],
            sgn: vec![0; taps],
            pos: 0,
            taps,
            shift,
            mask: taps - 1,
        }
    }
    fn predict(&self) -> i32 {
        let mut acc = 1i64 << (self.shift - 1);
        for i in 0..self.taps {
            acc += self.w[i] as i64 * self.hist[(self.pos + i) & self.mask] as i64;
        }
        as_i32(sar(acc, self.shift))
    }
    fn update(&mut self, err: i32, val: i32) {
        if err > 0 {
            for i in 0..self.taps {
                self.w[i] = self.w[i].wrapping_add(self.sgn[(self.pos + i) & self.mask] as i32);
            }
        } else if err < 0 {
            for i in 0..self.taps {
                self.w[i] = self.w[i].wrapping_sub(self.sgn[(self.pos + i) & self.mask] as i32);
            }
        }
        let next = (self.pos + self.taps - 1) & self.mask;
        self.pos = next;
        self.hist[next] = val;
        self.sgn[next] = if val > 0 { 1 } else if val < 0 { -1 } else { 0 };
    }
}

struct ChannelLadder {
    prev1: i32,
    f256: SignLms,
    f32: SignLms,
    f16: SignLms,
}

impl ChannelLadder {
    fn new() -> Self {
        Self {
            prev1: 0,
            f256: SignLms::new(256, 13),
            f32: SignLms::new(32, 11),
            f16: SignLms::new(16, 10),
        }
    }
    fn encode_sample(&mut self, x: i32) -> i32 {
        let r0 = x - self.prev1;
        self.prev1 = x;
        let p1 = self.f256.predict();
        let r1 = r0 - p1;
        self.f256.update(r1, r0);
        let p2 = self.f32.predict();
        let r2 = r1 - p2;
        self.f32.update(r2, r1);
        let p3 = self.f16.predict();
        let r3 = r2 - p3;
        self.f16.update(r3, r2);
        r3
    }
    fn decode_sample(&mut self, r3: i32) -> i32 {
        let p1 = self.f256.predict();
        let p2 = self.f32.predict();
        let p3 = self.f16.predict();
        let r2 = r3 + p3;
        self.f16.update(r3, r2);
        let r1 = r2 + p2;
        self.f32.update(r2, r1);
        let r0 = r1 + p1;
        self.f256.update(r1, r0);
        let x = r0 + self.prev1;
        self.prev1 = x;
        x
    }
}

struct CrossFilter {
    w: [i32; 16],
    hist: [i32; 16],
    sgn: [i8; 16],
    pos: usize,
}

impl CrossFilter {
    fn new() -> Self {
        Self {
            w: [0; 16],
            hist: [0; 16],
            sgn: [0; 16],
            pos: 0,
        }
    }
    fn predict(&mut self, ref_now: i32) -> i32 {
        self.pos = (self.pos + 15) & 15;
        self.hist[self.pos] = ref_now;
        self.sgn[self.pos] = if ref_now > 0 { 1 } else if ref_now < 0 { -1 } else { 0 };
        let mut acc = 1i64 << 9;
        for i in 0..16 {
            acc += self.w[i] as i64 * self.hist[(self.pos + i) & 15] as i64;
        }
        as_i32(sar(acc, 10))
    }
    fn update(&mut self, err: i32) {
        if err > 0 {
            for i in 0..16 {
                self.w[i] = self.w[i].wrapping_add(self.sgn[(self.pos + i) & 15] as i32);
            }
        } else if err < 0 {
            for i in 0..16 {
                self.w[i] = self.w[i].wrapping_sub(self.sgn[(self.pos + i) & 15] as i32);
            }
        }
    }
}

fn encode_front(l: &[i32], r: Option<&[i32]>, front: i32) -> Vec<u8> {
    let mut rc = RangeEncoder::new();
    let nf = l.len();
    let mut lad0 = ChannelLadder::new();
    let mut lad1 = ChannelLadder::new();
    let mut xf = CrossFilter::new();
    let mut rm0 = ResidualModel::new();
    let mut rm1 = ResidualModel::new();
    let mut avg0: i32 = 64;
    let mut avg1: i32 = 64;
    let ch = if r.is_some() { 2 } else { 1 };
    for i in 0..nf {
        let mut a = l[i];
        let mut b = r.map(|rr| rr[i]).unwrap_or(0);
        if ch == 2 && front == 1 {
            let s = a - b;
            a = b + (s >> 1);
            b = s;
        } else if ch == 2 && front == 2 {
            b = a - b;
        }
        let r0 = lad0.encode_sample(a);
        rm0.encode(&mut rc, r0, ResidualModel::mag_ctx((avg0 >> 4) as u32));
        avg0 = avg0 - (avg0 >> 4) + r0.abs();
        if ch == 2 {
            let r1 = lad1.encode_sample(b);
            let xp = xf.predict(r0);
            let e1 = r1 - xp;
            xf.update(e1);
            rm1.encode(&mut rc, e1, ResidualModel::mag_ctx((avg1 >> 4) as u32));
            avg1 = avg1 - (avg1 >> 4) + e1.abs();
        }
    }
    rc.finish()
}

fn decode_front(data: &[u8], nf: usize, ch: usize, front: i32) -> (Vec<i32>, Vec<i32>) {
    let mut rc = RangeDecoder::new(data);
    let mut l = vec![0i32; nf];
    let mut r = vec![0i32; nf];
    let mut lad0 = ChannelLadder::new();
    let mut lad1 = ChannelLadder::new();
    let mut xf = CrossFilter::new();
    let mut rm0 = ResidualModel::new();
    let mut rm1 = ResidualModel::new();
    let mut avg0: i32 = 64;
    let mut avg1: i32 = 64;
    for i in 0..nf {
        let r0 = rm0.decode(&mut rc, ResidualModel::mag_ctx((avg0 >> 4) as u32));
        avg0 = avg0 - (avg0 >> 4) + r0.abs();
        let a = lad0.decode_sample(r0);
        let mut b = 0;
        if ch == 2 {
            let e1 = rm1.decode(&mut rc, ResidualModel::mag_ctx((avg1 >> 4) as u32));
            avg1 = avg1 - (avg1 >> 4) + e1.abs();
            let xp = xf.predict(r0);
            xf.update(e1);
            b = lad1.decode_sample(e1 + xp);
        }
        if ch == 2 && front == 1 {
            let m = a;
            let s = b;
            r[i] = m - (s >> 1);
            l[i] = r[i] + s;
        } else if ch == 2 && front == 2 {
            l[i] = a;
            r[i] = a - b;
        } else {
            l[i] = a;
            if ch == 2 {
                r[i] = b;
            }
        }
    }
    (l, r)
}

fn samples_from(src: &[u8], n: usize, stride: usize, off: usize) -> Vec<i32> {
    (0..n).map(|i| read_i16(src, (i * stride + off) * 2)).collect()
}

pub fn encode_seat_b(src: &[u8]) -> Option<Vec<u8>> {
    if src.len() & 1 != 0 || src.len() < 64 {
        return None;
    }
    let mut best: Option<Vec<u8>> = None;
    let mut best_mode = 0u8;
    let mut consider = |mode: u8, body: Vec<u8>| {
        let better = match &best {
            None => true,
            Some(b) => body.len() + 1 < b.len(),
        };
        if better {
            best_mode = mode;
            let mut v = vec![0u8; 1 + body.len()];
            v[1..].copy_from_slice(&body);
            best = Some(v);
        }
    };
    let samples = src.len() >> 1;
    consider(0, encode_front(&samples_from(src, samples, 1, 0), None, 0));
    if src.len() & 3 == 0 {
        let frames = src.len() >> 2;
        let l = samples_from(src, frames, 2, 0);
        let r = samples_from(src, frames, 2, 1);
        for front in 0..3 {
            consider(0x40 | front as u8, encode_front(&l, Some(&r), front));
        }
        let p0 = samples_from(src, frames, 1, 0);
        let mut p1 = vec![0i32; frames];
        for i in 0..frames {
            p1[i] = read_i16(src, (frames + i) * 2);
        }
        consider(0x80 | 0x40, encode_front(&p0, Some(&p1), 0));
    }
    let mut best = best?;
    best[0] = best_mode;
    Some(best)
}

pub fn decode_seat_b(packed: &[u8], size: usize) -> Result<Vec<u8>, String> {
    if packed.is_empty() {
        return Err("ResZ LMS seat is truncated.".into());
    }
    if size & 1 != 0 {
        return Err("ResZ LMS seat has an odd size.".into());
    }
    let mode = packed[0];
    let body = &packed[1..];
    let stereo = mode & 0x40 != 0;
    let planar = mode & 0x80 != 0;
    let front = (mode & 3) as i32;
    let mut out = vec![0u8; size];
    if !stereo {
        let n = size >> 1;
        let (l, _) = decode_front(body, n, 1, 0);
        for i in 0..n {
            write_i16(&mut out, i * 2, l[i]);
        }
        return Ok(out);
    }
    if size & 3 != 0 {
        return Err("ResZ LMS stereo seat size is not a whole frame.".into());
    }
    let frames = size >> 2;
    let (l, r) = decode_front(body, frames, 2, if planar { 0 } else { front });
    if planar {
        for i in 0..frames {
            write_i16(&mut out, i * 2, l[i]);
            write_i16(&mut out, (frames + i) * 2, r[i]);
        }
        return Ok(out);
    }
    for i in 0..frames {
        write_i16(&mut out, i * 4, l[i]);
        write_i16(&mut out, i * 4 + 2, r[i]);
    }
    Ok(out)
}
