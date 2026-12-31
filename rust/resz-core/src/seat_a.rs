use crate::rc::{read_i16, write_i16, BitModel, RangeDecoder, RangeEncoder, ResidualModel};

fn encode_pcm_channel(rc: &mut RangeEncoder, x: &[i32], seat: i32) {
    let mut rm = ResidualModel::new();
    let mut flat_m = BitModel::new();
    let mut avg: i32 = 64;
    let n = x.len();
    if seat == 3 {
        let mut b = 0;
        while b < n {
            let end = (b + 32).min(n);
            let mut c1 = 0i32;
            let mut c2 = 0i32;
            for i in b..end {
                let p1 = if i >= 1 { x[i - 1] } else { 0 };
                let p2 = if i >= 2 { 2 * x[i - 1] - x[i - 2] } else { p1 };
                c1 += (x[i] - p1).abs();
                c2 += (x[i] - p2).abs();
            }
            let use2 = if c2 < c1 { 1 } else { 0 };
            rc.encode(flat_m.p as u32, use2);
            flat_m.update(use2, 4);
            for i in b..end {
                let p = if use2 != 0 {
                    if i >= 2 {
                        2 * x[i - 1] - x[i - 2]
                    } else if i >= 1 {
                        x[i - 1]
                    } else {
                        0
                    }
                } else if i >= 1 {
                    x[i - 1]
                } else {
                    0
                };
                let r = x[i] - p;
                rm.encode(rc, r, ResidualModel::mag_ctx((avg >> 4) as u32));
                avg = avg - (avg >> 4) + r.abs();
            }
            b += 32;
        }
    } else {
        for i in 0..n {
            let p = if seat == 0 {
                if i >= 1 { x[i - 1] } else { 0 }
            } else if seat == 1 {
                if i >= 2 {
                    2 * x[i - 1] - x[i - 2]
                } else if i >= 1 {
                    x[i - 1]
                } else {
                    0
                }
            } else if i >= 3 {
                3 * x[i - 1] - 3 * x[i - 2] + x[i - 3]
            } else if i >= 2 {
                2 * x[i - 1] - x[i - 2]
            } else if i >= 1 {
                x[i - 1]
            } else {
                0
            };
            let r = x[i] - p;
            rm.encode(rc, r, ResidualModel::mag_ctx((avg >> 4) as u32));
            avg = avg - (avg >> 4) + r.abs();
        }
    }
}

fn decode_pcm_channel(rc: &mut RangeDecoder, n: usize, seat: i32) -> Vec<i32> {
    let mut rm = ResidualModel::new();
    let mut flat_m = BitModel::new();
    let mut avg: i32 = 64;
    let mut x = vec![0i32; n];
    if seat == 3 {
        let mut b = 0;
        while b < n {
            let end = (b + 32).min(n);
            let use2 = rc.decode(flat_m.p as u32);
            flat_m.update(use2, 4);
            for i in b..end {
                let p = if use2 != 0 {
                    if i >= 2 {
                        2 * x[i - 1] - x[i - 2]
                    } else if i >= 1 {
                        x[i - 1]
                    } else {
                        0
                    }
                } else if i >= 1 {
                    x[i - 1]
                } else {
                    0
                };
                let r = rm.decode(rc, ResidualModel::mag_ctx((avg >> 4) as u32));
                x[i] = p + r;
                avg = avg - (avg >> 4) + r.abs();
            }
            b += 32;
        }
    } else {
        for i in 0..n {
            let p = if seat == 0 {
                if i >= 1 { x[i - 1] } else { 0 }
            } else if seat == 1 {
                if i >= 2 {
                    2 * x[i - 1] - x[i - 2]
                } else if i >= 1 {
                    x[i - 1]
                } else {
                    0
                }
            } else if i >= 3 {
                3 * x[i - 1] - 3 * x[i - 2] + x[i - 3]
            } else if i >= 2 {
                2 * x[i - 1] - x[i - 2]
            } else if i >= 1 {
                x[i - 1]
            } else {
                0
            };
            let r = rm.decode(rc, ResidualModel::mag_ctx((avg >> 4) as u32));
            x[i] = p + r;
            avg = avg - (avg >> 4) + r.abs();
        }
    }
    x
}

fn encode_bytes_seat(src: &[u8], seat: i32) -> Vec<u8> {
    let mut rc = RangeEncoder::new();
    if seat == 0 {
        let mut m = vec![BitModel::new(); 256 * 256];
        let mut prev = 0usize;
        for &b in src {
            let mut ctx = 1usize;
            let base = prev * 256;
            for bit in (0..8).rev() {
                let v = ((b >> bit) & 1) as i32;
                rc.encode(m[base + ctx].p as u32, v);
                m[base + ctx].update(v, 5);
                ctx = (ctx << 1) | v as usize;
            }
            prev = b as usize;
        }
    } else {
        let lag = if seat == 1 { 1 } else if seat == 2 { 2 } else { 4 };
        let mut rm = ResidualModel::new();
        let mut avg: i32 = 16;
        for i in 0..src.len() {
            let p = if i >= lag { src[i - lag] } else { 0 };
            let mut d = (src[i].wrapping_sub(p)) as i32;
            if d >= 128 {
                d -= 256;
            }
            rm.encode(&mut rc, d, ResidualModel::mag_ctx((avg >> 4) as u32));
            avg = avg - (avg >> 4) + d.abs();
        }
    }
    rc.finish()
}

fn decode_bytes_seat(data: &[u8], orig_len: usize, seat: i32) -> Vec<u8> {
    let mut rc = RangeDecoder::new(data);
    let mut out = vec![0u8; orig_len];
    if seat == 0 {
        let mut m = vec![BitModel::new(); 256 * 256];
        let mut prev = 0usize;
        for i in 0..orig_len {
            let mut ctx = 1usize;
            let base = prev * 256;
            for _ in (0..8).rev() {
                let v = rc.decode(m[base + ctx].p as u32);
                m[base + ctx].update(v, 5);
                ctx = (ctx << 1) | v as usize;
            }
            out[i] = (ctx & 255) as u8;
            prev = out[i] as usize;
        }
    } else {
        let lag = if seat == 1 { 1 } else if seat == 2 { 2 } else { 4 };
        let mut rm = ResidualModel::new();
        let mut avg: i32 = 16;
        for i in 0..orig_len {
            let p = if i >= lag { out[i - lag] } else { 0 };
            let d = rm.decode(&mut rc, ResidualModel::mag_ctx((avg >> 4) as u32));
            out[i] = p.wrapping_add(d as u8);
            avg = avg - (avg >> 4) + d.abs();
        }
    }
    out
}

fn load_samples(src: &[u8], n: usize, stride: usize, ch_off: usize) -> Vec<i32> {
    (0..n).map(|i| read_i16(src, (i * stride + ch_off) * 2)).collect()
}

pub fn encode_seat_a(src: &[u8]) -> Option<Vec<u8>> {
    if src.is_empty() {
        return None;
    }
    let mut best: Option<Vec<u8>> = None;
    let mut best_mode = 0u8;
    let mut try_cand = |mode: u8, body: Vec<u8>| {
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

    if src.len() & 1 == 0 && src.len() >= 64 {
        let samples = src.len() >> 1;
        let even_frames = src.len() & 3 == 0;
        let frames = if even_frames { src.len() >> 2 } else { samples };
        let x = load_samples(src, samples, 1, 0);
        for seat in 0..4 {
            let mut rc = RangeEncoder::new();
            encode_pcm_channel(&mut rc, &x, seat);
            try_cand(0x80 | seat as u8, rc.finish());
        }
        if even_frames && frames >= 32 {
            let l = load_samples(src, frames, 2, 0);
            let r = load_samples(src, frames, 2, 1);
            for front in 0..2 {
                let mut c0 = vec![0i32; frames];
                let mut c1 = vec![0i32; frames];
                for i in 0..frames {
                    if front == 1 {
                        let s = l[i] - r[i];
                        c0[i] = r[i] + (s >> 1);
                        c1[i] = s;
                    } else {
                        c0[i] = l[i];
                        c1[i] = r[i];
                    }
                }
                for seat in 0..4 {
                    let mut rc = RangeEncoder::new();
                    encode_pcm_channel(&mut rc, &c0, seat);
                    encode_pcm_channel(&mut rc, &c1, seat);
                    try_cand(0x80 | ((front as u8) << 4) | seat as u8 | 0x40, rc.finish());
                }
            }
            let p0 = load_samples(src, frames, 1, 0);
            let mut p1 = vec![0i32; frames];
            for i in 0..frames {
                p1[i] = read_i16(src, (frames + i) * 2);
            }
            for seat in 0..4 {
                let mut rc = RangeEncoder::new();
                encode_pcm_channel(&mut rc, &p0, seat);
                encode_pcm_channel(&mut rc, &p1, seat);
                try_cand(0x80 | (2 << 4) | seat as u8 | 0x40, rc.finish());
            }
        }
    }
    for seat in 0..4 {
        try_cand(seat as u8, encode_bytes_seat(src, seat));
    }
    let mut best = best?;
    best[0] = best_mode;
    Some(best)
}

pub fn decode_seat_a(packed: &[u8], size: usize) -> Result<Vec<u8>, String> {
    if packed.is_empty() {
        return Err("ResZ range seat is truncated.".into());
    }
    let mode = packed[0];
    let body = &packed[1..];
    if mode & 0x80 != 0 {
        if size & 1 != 0 {
            return Err("ResZ range PCM seat has an odd size.".into());
        }
        let front = (mode >> 4) & 3;
        let seat = (mode & 15) as i32;
        let stereo = mode & 0x40 != 0;
        let mut rc = RangeDecoder::new(body);
        let mut out = vec![0u8; size];
        if !stereo {
            let n = size >> 1;
            let x = decode_pcm_channel(&mut rc, n, seat);
            for i in 0..n {
                write_i16(&mut out, i * 2, x[i]);
            }
            return Ok(out);
        }
        if size & 3 != 0 {
            return Err("ResZ range stereo seat size is not a whole frame.".into());
        }
        let frames = size >> 2;
        let c0 = decode_pcm_channel(&mut rc, frames, seat);
        let c1 = decode_pcm_channel(&mut rc, frames, seat);
        if front == 2 {
            for i in 0..frames {
                write_i16(&mut out, i * 2, c0[i]);
                write_i16(&mut out, (frames + i) * 2, c1[i]);
            }
            return Ok(out);
        }
        for i in 0..frames {
            let mut l = c0[i];
            let mut r = c1[i];
            if front == 1 {
                let m = c0[i];
                let s = c1[i];
                r = m - (s >> 1);
                l = r + s;
            }
            write_i16(&mut out, i * 4, l);
            write_i16(&mut out, i * 4 + 2, r);
        }
        return Ok(out);
    }
    Ok(decode_bytes_seat(body, size, (mode & 3) as i32))
}
