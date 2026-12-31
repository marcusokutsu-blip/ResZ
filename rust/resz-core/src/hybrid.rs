use crate::rc::{as_i32, read_i16, sar, write_i16, RangeDecoder, RangeEncoder, ResidualModel};
use crate::wav::parse_wav;

const BLK: usize = 512;
const BANDS: [(usize, usize); 13] = [
    (2, 4), (4, 6), (6, 9), (9, 13), (13, 18), (18, 25), (25, 34),
    (34, 46), (46, 62), (62, 84), (84, 112), (112, 148), (148, 175),
];
const ATH: [f64; 13] = [-76., -80., -83., -85., -86., -86., -86., -85., -84., -82., -79., -74., -68.];

fn lround(x: f64) -> i32 {
    if x >= 0.0 { (x + 0.5).floor() as i32 } else { (x - 0.5).ceil() as i32 }
}
fn band_ath(j: usize) -> f64 {
    0.5 * 32768.0 * 32768.0 * 10f64.powf(ATH[j] / 10.0)
}

fn fft512(re: &mut [f64; 512], im: &mut [f64; 512]) {
    let n = 512;
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * std::f64::consts::PI / len as f64;
        let wlen_re = ang.cos();
        let wlen_im = ang.sin();
        let mut i = 0;
        while i < n {
            let mut w_re = 1.0;
            let mut w_im = 0.0;
            for jj in 0..len / 2 {
                let u_re = re[i + jj];
                let u_im = im[i + jj];
                let v_re = re[i + jj + len / 2] * w_re - im[i + jj + len / 2] * w_im;
                let v_im = re[i + jj + len / 2] * w_im + im[i + jj + len / 2] * w_re;
                re[i + jj] = u_re + v_re;
                im[i + jj] = u_im + v_im;
                re[i + jj + len / 2] = u_re - v_re;
                im[i + jj + len / 2] = u_im - v_im;
                let n_re = w_re * wlen_re - w_im * wlen_im;
                w_im = w_re * wlen_im + w_im * wlen_re;
                w_re = n_re;
            }
            i += len;
        }
        len <<= 1;
    }
}

struct SignLms { w: Vec<i32>, hist: Vec<i32>, sgn: Vec<i8>, pos: usize, taps: usize, shift: u32, mask: usize }
impl SignLms {
    fn new(taps: usize, shift: u32) -> Self {
        Self { w: vec![0; taps], hist: vec![0; taps], sgn: vec![0; taps], pos: 0, taps, shift, mask: taps - 1 }
    }
    fn predict(&self) -> i32 {
        let mut acc = 1i64 << (self.shift - 1);
        for i in 0..self.taps { acc += self.w[i] as i64 * self.hist[(self.pos + i) & self.mask] as i64; }
        as_i32(sar(acc, self.shift))
    }
    fn update(&mut self, err: i32, val: i32) {
        if err > 0 { for i in 0..self.taps { self.w[i] = self.w[i].wrapping_add(self.sgn[(self.pos + i) & self.mask] as i32); } }
        else if err < 0 { for i in 0..self.taps { self.w[i] = self.w[i].wrapping_sub(self.sgn[(self.pos + i) & self.mask] as i32); } }
        self.pos = (self.pos + self.taps - 1) & self.mask;
        self.hist[self.pos] = val;
        self.sgn[self.pos] = if val > 0 { 1 } else if val < 0 { -1 } else { 0 };
    }
}
struct Shifted { prev1: i32, f256: SignLms, f32: SignLms, f16: SignLms }
impl Shifted {
    fn new() -> Self { Self { prev1: 0, f256: SignLms::new(256, 13), f32: SignLms::new(32, 11), f16: SignLms::new(16, 10) } }
    fn encode_q(&mut self, q: i32, b: i32) -> i32 {
        let p1 = self.f256.predict(); let p2 = self.f32.predict(); let p3 = self.f16.predict();
        let pred = self.prev1 + p1 + p2 + p3;
        let pred_q = if b == 0 { pred } else { (pred + (1 << (b - 1))) >> b };
        let rq = q - pred_q;
        self.step(q, b, p1, p2, p3);
        rq
    }
    fn decode_q(&mut self, rq: i32, b: i32) -> i32 {
        let p1 = self.f256.predict(); let p2 = self.f32.predict(); let p3 = self.f16.predict();
        let pred = self.prev1 + p1 + p2 + p3;
        let pred_q = if b == 0 { pred } else { (pred + (1 << (b - 1))) >> b };
        let q = rq + pred_q;
        self.step(q, b, p1, p2, p3);
        q
    }
    fn step(&mut self, q: i32, b: i32, p1: i32, p2: i32, p3: i32) {
        let x = q << b;
        let r0 = x - self.prev1;
        self.prev1 = x;
        let r1 = r0 - p1; self.f256.update(r1, r0);
        let r2 = r1 - p2; self.f32.update(r2, r1);
        let r3 = r2 - p3; self.f16.update(r3, r2);
    }
}

fn encode_mode(quant: &[Vec<i32>; 2], bshift: &[Vec<i32>; 2], nf: usize, ch: usize, nblk: usize, front: i32) -> Vec<u8> {
    let mut rc = RangeEncoder::new();
    let mut lad0 = Shifted::new();
    let mut lad1 = Shifted::new();
    let mut rm0 = ResidualModel::new();
    let mut rm1 = ResidualModel::new();
    let mut avg0 = 64i32;
    let mut avg1 = 64i32;
    for blk in 0..nblk {
        let start = blk * BLK;
        let len = BLK.min(nf - start);
        let mut b0 = bshift[0][blk];
        let mut b1 = if ch == 2 { bshift[1][blk] } else { 0 };
        if ch == 2 && front == 1 {
            let bm = b0.min(b1);
            b0 = bm; b1 = bm;
        }
        for k in (0..4).rev() { rc.encode(2048, (b0 >> k) & 1); }
        if ch == 2 && front == 0 {
            for k in (0..4).rev() { rc.encode(2048, (b1 >> k) & 1); }
        }
        for i in 0..len {
            let idx = start + i;
            let mut q0 = quant[0][idx];
            let mut q1 = if ch == 2 { quant[1][idx] } else { 0 };
            if ch == 2 && front == 1 {
                let l = (quant[0][idx] << bshift[0][blk]) >> b0;
                let r = (quant[1][idx] << bshift[1][blk]) >> b0;
                let s = l - r;
                q0 = r + (s >> 1);
                q1 = s;
            }
            let r0 = lad0.encode_q(q0, b0);
            rm0.encode(&mut rc, r0, ResidualModel::mag_ctx((avg0 >> 4) as u32));
            avg0 = avg0 - (avg0 >> 4) + r0.abs();
            if ch == 2 {
                let r1 = lad1.encode_q(q1, b1);
                rm1.encode(&mut rc, r1, ResidualModel::mag_ctx((avg1 >> 4) as u32));
                avg1 = avg1 - (avg1 >> 4) + r1.abs();
            }
        }
    }
    rc.finish()
}

pub fn encode_hybrid(src: &[u8], margin_db: i32) -> Result<(Vec<u8>, Vec<u8>), String> {
    let wav = parse_wav(src).ok_or("Hybrid LOSSY mode needs a 16-bit PCM WAV (mono or stereo).")?;
    if wav.bits_per_sample != 16 || (wav.channels != 1 && wav.channels != 2) {
        return Err("Hybrid LOSSY mode needs a 16-bit PCM WAV (mono or stereo).".into());
    }
    let ch = wav.channels as usize;
    let nf = wav.data_size / (2 * ch);
    let mut orig = [vec![0i32; nf], vec![0i32; nf]];
    for i in 0..nf {
        let o = wav.data_offset + i * 2 * ch;
        orig[0][i] = read_i16(src, o);
        if ch == 2 { orig[1][i] = read_i16(src, o + 2); }
    }
    let mut hann = [0f64; 512];
    let mut hann_pow = 0.0;
    for i in 0..BLK {
        hann[i] = 0.5 * (1.0 - (2.0 * std::f64::consts::PI * i as f64 / (BLK - 1) as f64).cos());
        hann_pow += hann[i] * hann[i];
    }
    let nblk = ((nf + BLK - 1) / BLK).max(1);
    let mut bshift = [vec![0i32; nblk], vec![0i32; nblk]];
    let mut quant = [vec![0i32; nf], vec![0i32; nf]];
    let margin_lin = 10f64.powf(-(margin_db as f64) / 10.0);
    let mut re = [0f64; 512];
    let mut im = [0f64; 512];
    let mut ere = [0f64; 512];
    let mut eim = [0f64; 512];
    for blk in 0..nblk {
        let start = blk * BLK;
        let len = BLK.min(nf.saturating_sub(start));
        for c in 0..ch {
            for i in 0..BLK {
                let s = if i < len { orig[c][start + i] as f64 } else { 0.0 };
                re[i] = s * hann[i];
                im[i] = 0.0;
            }
            fft512(&mut re, &mut im);
            let mut sbin = [0f64; 13];
            let mut tmin = 1e30;
            for j in 0..13 {
                let mut psum = 0.0;
                let cnt = (BANDS[j].1 - BANDS[j].0) as f64;
                for k in BANDS[j].0..BANDS[j].1 { psum += re[k] * re[k] + im[k] * im[k]; }
                sbin[j] = psum / cnt / hann_pow;
                let mask = (sbin[j] * margin_lin).max(band_ath(j));
                if mask < tmin { tmin = mask; }
            }
            let mut best_b = 0;
            for b in 1..=8 {
                let qvar = 2f64.powi(2 * b) / 12.0;
                if qvar <= tmin { best_b = b; } else { break; }
            }
            bshift[c][blk] = best_b;
            for i in 0..BLK {
                if i < len {
                    let x = orig[c][start + i];
                    let mut q = if best_b == 0 { x } else { lround(x as f64 / (1 << best_b) as f64) };
                    let mut xq = q << best_b;
                    if xq > 32767 { q -= 1; xq = q << best_b; }
                    if xq < -32768 { q += 1; xq = q << best_b; }
                    quant[c][start + i] = q;
                    let e = (x - xq) as f64;
                    ere[i] = e * hann[i];
                    eim[i] = 0.0;
                } else {
                    ere[i] = 0.0; eim[i] = 0.0;
                }
            }
            let _ = (sbin, ere, eim);
        }
    }
    let mut best = encode_mode(&quant, &bshift, nf, ch, nblk, 0);
    let mut front = 0u8;
    if ch == 2 {
        let ms = encode_mode(&quant, &bshift, nf, ch, nblk, 1);
        if ms.len() < best.len() { best = ms; front = 1; }
    }
    let header = &src[..wav.data_offset];
    let tail = &src[wav.data_offset + wav.data_size..];
    let mut packed = vec![0u8; 16 + header.len() + tail.len() + best.len()];
    packed[0] = front;
    packed[1] = ch as u8;
    packed[2] = (margin_db & 255) as u8;
    packed[4..8].copy_from_slice(&(header.len() as u32).to_le_bytes());
    packed[8..12].copy_from_slice(&(tail.len() as u32).to_le_bytes());
    packed[12..16].copy_from_slice(&(nf as u32).to_le_bytes());
    packed[16..16 + header.len()].copy_from_slice(header);
    packed[16 + header.len()..16 + header.len() + tail.len()].copy_from_slice(tail);
    packed[16 + header.len() + tail.len()..].copy_from_slice(&best);

    let mut lossy = src.to_vec();
    for blk in 0..nblk {
        let start = blk * BLK;
        let len = BLK.min(nf.saturating_sub(start));
        for i in 0..len {
            let idx = start + i;
            let o = wav.data_offset + idx * 2 * ch;
            write_i16(&mut lossy, o, quant[0][idx] << bshift[0][blk]);
            if ch == 2 { write_i16(&mut lossy, o + 2, quant[1][idx] << bshift[1][blk]); }
        }
    }
    Ok((packed, lossy))
}

pub fn decode_hybrid(packed: &[u8]) -> Result<Vec<u8>, String> {
    if packed.len() < 16 { return Err("ResZ hybrid pack is truncated.".into()); }
    let front = packed[0];
    let ch = packed[1] as usize;
    let hdr_len = u32::from_le_bytes(packed[4..8].try_into().unwrap()) as usize;
    let tail_len = u32::from_le_bytes(packed[8..12].try_into().unwrap()) as usize;
    let nf = u32::from_le_bytes(packed[12..16].try_into().unwrap()) as usize;
    if ch != 1 && ch != 2 { return Err("ResZ hybrid channel count is invalid.".into()); }
    if 16 + hdr_len + tail_len > packed.len() { return Err("ResZ hybrid pack is truncated.".into()); }
    let header = &packed[16..16 + hdr_len];
    let tail = &packed[16 + hdr_len..16 + hdr_len + tail_len];
    let mut rc = RangeDecoder::new(&packed[16 + hdr_len + tail_len..]);
    let nblk = ((nf + BLK - 1) / BLK).max(1);
    let mut lad0 = Shifted::new();
    let mut lad1 = Shifted::new();
    let mut rm0 = ResidualModel::new();
    let mut rm1 = ResidualModel::new();
    let mut avg0 = 64i32;
    let mut avg1 = 64i32;
    let mut l = vec![0i32; nf];
    let mut r = vec![0i32; nf];
    for blk in 0..nblk {
        let start = blk * BLK;
        let len = BLK.min(nf.saturating_sub(start));
        let mut b0 = 0i32;
        for _ in 0..4 { b0 = (b0 << 1) | rc.decode(2048); }
        let mut b1 = 0i32;
        if ch == 2 && front == 0 {
            for _ in 0..4 { b1 = (b1 << 1) | rc.decode(2048); }
        } else if ch == 2 { b1 = b0; }
        for i in 0..len {
            let idx = start + i;
            let r0 = rm0.decode(&mut rc, ResidualModel::mag_ctx((avg0 >> 4) as u32));
            avg0 = avg0 - (avg0 >> 4) + r0.abs();
            let mut q0 = lad0.decode_q(r0, b0);
            let mut q1 = 0;
            if ch == 2 {
                let r1 = rm1.decode(&mut rc, ResidualModel::mag_ctx((avg1 >> 4) as u32));
                avg1 = avg1 - (avg1 >> 4) + r1.abs();
                q1 = lad1.decode_q(r1, b1);
            }
            if ch == 2 && front == 1 {
                let m = q0; let s = q1;
                let rr = m - (s >> 1);
                let ll = rr + s;
                l[idx] = ll << b0;
                r[idx] = rr << b0;
            } else {
                l[idx] = q0 << b0;
                if ch == 2 { r[idx] = q1 << b1; }
            }
            let _ = (&mut q0, &mut q1);
        }
    }
    let mut out = vec![0u8; hdr_len + nf * 2 * ch + tail_len];
    out[..hdr_len].copy_from_slice(header);
    for i in 0..nf {
        write_i16(&mut out, hdr_len + i * 2 * ch, l[i]);
        if ch == 2 { write_i16(&mut out, hdr_len + i * 2 * ch + 2, r[i]); }
    }
    out[hdr_len + nf * 2 * ch..].copy_from_slice(tail);
    Ok(out)
}
