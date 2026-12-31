//! Seats 0–13, matching src/codec.ts.

const FLAT_BLOCK: usize = 32;

fn sample_at(src: &[u8], i: usize) -> u32 {
    src[i * 2] as u32 | ((src[i * 2 + 1] as u32) << 8)
}
fn write_sample(dst: &mut [u8], i: usize, s: u32) {
    dst[i * 2] = (s & 255) as u8;
    dst[i * 2 + 1] = ((s >> 8) & 255) as u8;
}
fn abs16(d: u32) -> i32 {
    let s = ((d << 16) as i32) >> 16;
    if s < 0 { -s } else { s }
}

pub fn forward(src: &[u8], method: u8) -> Vec<u8> {
    match method {
        2 => step_forward(src),
        3 => lane_forward(src),
        4 => split_forward(src),
        5 => lag2_forward(src),
        6 => lag8_forward(src),
        7 => lpc_forward(src),
        8 => haar_forward(src),
        9 => haar2_forward(src),
        11 => pcm_delta(src, 1),
        12 => pcm_delta(src, 2),
        13 => pcm4_forward(src),
        _ => src.to_vec(),
    }
}

pub fn back(src: &[u8], method: u8) -> Vec<u8> {
    match method {
        2 => step_back(src),
        3 => lane_back(src),
        4 => split_back(src),
        5 => lag2_back(src),
        6 => lag8_back(src),
        7 => lpc_back(src),
        8 => haar_back(src),
        9 => haar2_back(src),
        11 => pcm_delta_back(src, 1),
        12 => pcm_delta_back(src, 2),
        13 => pcm4_back(src),
        _ => src.to_vec(),
    }
}

fn step_forward(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    if src.is_empty() {
        return o;
    }
    o[0] = src[0];
    for i in 1..src.len() {
        o[i] = src[i].wrapping_sub(src[i - 1]);
    }
    o
}
fn step_back(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    if src.is_empty() {
        return o;
    }
    o[0] = src[0];
    for i in 1..src.len() {
        o[i] = o[i - 1].wrapping_add(src[i]);
    }
    o
}
fn lane_forward(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    for i in 0..src.len() {
        o[i] = if i < 4 { src[i] } else { src[i].wrapping_sub(src[i - 4]) };
    }
    o
}
fn lane_back(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    for i in 0..src.len() {
        o[i] = if i < 4 { src[i] } else { src[i].wrapping_add(o[i - 4]) };
    }
    o
}
fn split_forward(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    let n = src.len() - (src.len() % 4);
    let mut i = 0;
    while i < n {
        let a = src[i];
        let b = src[i + 1];
        let c = src[i + 2];
        let d = src[i + 3];
        o[i] = a;
        o[i + 1] = c.wrapping_sub(a);
        o[i + 2] = b.wrapping_sub(a);
        o[i + 3] = d.wrapping_sub(c);
        i += 4;
    }
    while i < src.len() {
        o[i] = src[i];
        i += 1;
    }
    o
}
fn split_back(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    let n = src.len() - (src.len() % 4);
    let mut i = 0;
    while i < n {
        let a = src[i];
        let c = a.wrapping_add(src[i + 1]);
        let b = a.wrapping_add(src[i + 2]);
        let d = c.wrapping_add(src[i + 3]);
        o[i] = a;
        o[i + 1] = b;
        o[i + 2] = c;
        o[i + 3] = d;
        i += 4;
    }
    while i < src.len() {
        o[i] = src[i];
        i += 1;
    }
    o
}
fn lag2_forward(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    if src.is_empty() {
        return o;
    }
    o[0] = src[0];
    if src.len() > 1 {
        o[1] = src[1].wrapping_sub(src[0]);
    }
    for i in 2..src.len() {
        o[i] = src[i].wrapping_sub(src[i - 2]);
    }
    o
}
fn lag2_back(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    if src.is_empty() {
        return o;
    }
    o[0] = src[0];
    if src.len() > 1 {
        o[1] = src[1].wrapping_add(o[0]);
    }
    for i in 2..src.len() {
        o[i] = src[i].wrapping_add(o[i - 2]);
    }
    o
}
fn lag8_forward(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    for i in 0..src.len() {
        o[i] = if i < 8 { src[i] } else { src[i].wrapping_sub(src[i - 8]) };
    }
    o
}
fn lag8_back(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    for i in 0..src.len() {
        o[i] = if i < 8 { src[i] } else { src[i].wrapping_add(o[i - 8]) };
    }
    o
}
fn lpc_forward(src: &[u8]) -> Vec<u8> {
    let coeffs = [154u32, 51, 26, 13];
    let mut o = vec![0u8; src.len()];
    for i in 0..src.len() {
        if i < 4 {
            o[i] = src[i];
            continue;
        }
        let mut pred = 0u32;
        for k in 0..4 {
            pred += (coeffs[k] * src[i - 1 - k] as u32) >> 8;
        }
        o[i] = src[i].wrapping_sub(pred as u8);
    }
    o
}
fn lpc_back(src: &[u8]) -> Vec<u8> {
    let coeffs = [154u32, 51, 26, 13];
    let mut o = vec![0u8; src.len()];
    for i in 0..src.len() {
        if i < 4 {
            o[i] = src[i];
            continue;
        }
        let mut pred = 0u32;
        for k in 0..4 {
            pred += (coeffs[k] * o[i - 1 - k] as u32) >> 8;
        }
        o[i] = src[i].wrapping_add(pred as u8);
    }
    o
}
fn haar_forward(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    let n = src.len() & !1;
    let half = n >> 1;
    for i in 0..half {
        let a = src[i * 2];
        let b = src[i * 2 + 1];
        o[i] = a;
        o[half + i] = b.wrapping_sub(a);
    }
    if n < src.len() {
        o[n] = src[n];
    }
    o
}
fn haar_back(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    let n = src.len() & !1;
    let half = n >> 1;
    for i in 0..half {
        let a = src[i];
        let d = src[half + i];
        o[i * 2] = a;
        o[i * 2 + 1] = a.wrapping_add(d);
    }
    if n < src.len() {
        o[n] = src[n];
    }
    o
}
fn haar2_forward(src: &[u8]) -> Vec<u8> {
    let mid = haar_forward(src);
    let n = src.len() & !1;
    let half = n >> 1;
    let coarse = haar_forward(&mid[..half]);
    let mut o = mid;
    o[..coarse.len()].copy_from_slice(&coarse);
    o
}
fn haar2_back(src: &[u8]) -> Vec<u8> {
    let n = src.len() & !1;
    let half = n >> 1;
    let coarse = haar_back(&src[..half]);
    let mut mid = src.to_vec();
    mid[..coarse.len()].copy_from_slice(&coarse);
    haar_back(&mid)
}
fn pcm_delta(src: &[u8], lag: usize) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    let n = src.len() & !1;
    let samples = n >> 1;
    let warm = lag;
    for i in 0..samples.min(warm) {
        write_sample(&mut o, i, sample_at(src, i));
    }
    for i in warm..samples {
        let s = sample_at(src, i);
        let pred = sample_at(src, i - lag);
        write_sample(&mut o, i, s.wrapping_sub(pred) & 0xffff);
    }
    for i in n..src.len() {
        o[i] = src[i];
    }
    o
}
fn pcm_delta_back(src: &[u8], lag: usize) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    let n = src.len() & !1;
    let samples = n >> 1;
    let warm = lag;
    for i in 0..samples.min(warm) {
        write_sample(&mut o, i, sample_at(src, i));
    }
    for i in warm..samples {
        let d = sample_at(src, i);
        let pred = sample_at(&o, i - lag);
        write_sample(&mut o, i, d.wrapping_add(pred) & 0xffff);
    }
    for i in n..src.len() {
        o[i] = src[i];
    }
    o
}
fn pcm4_forward(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    let n = src.len() & !1;
    let samples = n >> 1;
    if samples > 0 {
        write_sample(&mut o, 0, sample_at(src, 0));
    }
    if samples > 1 {
        write_sample(&mut o, 1, sample_at(src, 1));
    }
    let mut p1 = if samples > 0 { sample_at(src, 0) } else { 0 };
    let mut p0 = if samples > 1 { sample_at(src, 1) } else { 0 };
    for i in 2..samples {
        let s = sample_at(src, i);
        let pred = (2 * p0).wrapping_sub(p1) & 0xffff;
        write_sample(&mut o, i, s.wrapping_sub(pred) & 0xffff);
        p1 = p0;
        p0 = s;
    }
    for i in n..src.len() {
        o[i] = src[i];
    }
    o
}
fn pcm4_back(src: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    let n = src.len() & !1;
    let samples = n >> 1;
    if samples > 0 {
        write_sample(&mut o, 0, sample_at(src, 0));
    }
    if samples > 1 {
        write_sample(&mut o, 1, sample_at(src, 1));
    }
    let mut p1 = if samples > 0 { sample_at(&o, 0) } else { 0 };
    let mut p0 = if samples > 1 { sample_at(&o, 1) } else { 0 };
    for i in 2..samples {
        let d = sample_at(src, i);
        let pred = (2 * p0).wrapping_sub(p1) & 0xffff;
        let s = d.wrapping_add(pred) & 0xffff;
        write_sample(&mut o, i, s);
        p1 = p0;
        p0 = s;
    }
    for i in n..src.len() {
        o[i] = src[i];
    }
    o
}

pub struct FlatOut {
    pub residual: Vec<u8>,
    pub map: Vec<u8>,
    pub n_blocks: u32,
}

pub fn flat_forward(src: &[u8]) -> FlatOut {
    let n = src.len() & !1;
    let samples = n >> 1;
    let n_blocks = ((samples + FLAT_BLOCK - 1) / FLAT_BLOCK).max(1) as u32;
    let mut map = vec![0u8; ((n_blocks as usize) + 7) >> 3];
    let mut o = vec![0u8; src.len()];
    if samples > 0 {
        write_sample(&mut o, 0, sample_at(src, 0));
    }
    if samples > 1 {
        write_sample(&mut o, 1, sample_at(src, 1));
    }
    let mut p1 = if samples > 0 { sample_at(src, 0) } else { 0 };
    let mut p0 = if samples > 1 { sample_at(src, 1) } else { 0 };
    let mut i = 2usize;
    while i < samples {
        let block = i / FLAT_BLOCK;
        let end = samples.min((block + 1) * FLAT_BLOCK);
        let mut cost1 = 0i32;
        let mut cost2 = 0i32;
        let mut a1 = p1;
        let mut a0 = p0;
        for j in i..end {
            let s = sample_at(src, j);
            cost1 += abs16(s.wrapping_sub(a0) & 0xffff);
            cost2 += abs16(s.wrapping_sub((2 * a0).wrapping_sub(a1) & 0xffff) & 0xffff);
            a1 = a0;
            a0 = s;
        }
        let use2 = cost2 < cost1;
        if use2 {
            map[block >> 3] |= 1 << (block & 7);
        }
        for j in i..end {
            let s = sample_at(src, j);
            let pred = if use2 {
                (2 * p0).wrapping_sub(p1) & 0xffff
            } else {
                p0
            };
            write_sample(&mut o, j, s.wrapping_sub(pred) & 0xffff);
            p1 = p0;
            p0 = s;
        }
        i = end;
    }
    for i in n..src.len() {
        o[i] = src[i];
    }
    FlatOut {
        residual: o,
        map,
        n_blocks,
    }
}

pub fn flat_back(src: &[u8], map: &[u8]) -> Vec<u8> {
    let mut o = vec![0u8; src.len()];
    let n = src.len() & !1;
    let samples = n >> 1;
    if samples > 0 {
        write_sample(&mut o, 0, sample_at(src, 0));
    }
    if samples > 1 {
        write_sample(&mut o, 1, sample_at(src, 1));
    }
    let mut p1 = if samples > 0 { sample_at(&o, 0) } else { 0 };
    let mut p0 = if samples > 1 { sample_at(&o, 1) } else { 0 };
    for i in 2..samples {
        let block = i / FLAT_BLOCK;
        let use2 = ((map.get(block >> 3).copied().unwrap_or(0) >> (block & 7)) & 1) != 0;
        let d = sample_at(src, i);
        let pred = if use2 {
            (2 * p0).wrapping_sub(p1) & 0xffff
        } else {
            p0
        };
        let s = d.wrapping_add(pred) & 0xffff;
        write_sample(&mut o, i, s);
        p1 = p0;
        p0 = s;
    }
    for i in n..src.len() {
        o[i] = src[i];
    }
    o
}

pub fn spread(src: &[u8]) -> f64 {
    let n = src.len().min(4096);
    if n == 0 {
        return 0.0;
    }
    let mut sum = 0u32;
    for i in 0..n {
        let v = src[i];
        sum += if v < 128 { v as u32 } else { 256 - v as u32 };
    }
    sum as f64 / n as f64
}
