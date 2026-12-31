use crate::rc::{RangeDecoder, RangeEncoder, ResidualModel};

pub struct PnmInfo {
    pub ok: bool,
    pub channels: usize,
    pub width: usize,
    pub height: usize,
    pub hdr_len: usize,
}

pub fn parse_pnm(buf: &[u8]) -> PnmInfo {
    let fail = PnmInfo {
        ok: false,
        channels: 0,
        width: 0,
        height: 0,
        hdr_len: 0,
    };
    if buf.len() < 10 || buf[0] != b'P' || (buf[1] != b'5' && buf[1] != b'6') {
        return fail;
    }
    let channels = if buf[1] == b'5' { 1 } else { 3 };
    let mut i = 2usize;
    let skip = |i: &mut usize| {
        while *i < buf.len() {
            if buf[*i] == b'#' {
                while *i < buf.len() && buf[*i] != b'\n' {
                    *i += 1;
                }
            } else if matches!(buf[*i], b' ' | b'\t' | b'\r' | b'\n') {
                *i += 1;
            } else {
                break;
            }
        }
    };
    let read_int = |i: &mut usize| {
        skip(i);
        let mut v = 0usize;
        let mut any = false;
        while *i < buf.len() && buf[*i] >= b'0' && buf[*i] <= b'9' {
            v = v * 10 + (buf[*i] - b'0') as usize;
            *i += 1;
            any = true;
        }
        if any { v } else { 0 }
    };
    let width = read_int(&mut i);
    let height = read_int(&mut i);
    let maxval = read_int(&mut i);
    if i < buf.len() && matches!(buf[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    if width > 0 && height > 0 && maxval == 255 && buf.len() == i + width * height * channels {
        PnmInfo {
            ok: true,
            channels,
            width,
            height,
            hdr_len: i,
        }
    } else {
        fail
    }
}

fn med_pred(w: i32, n: i32, nw: i32) -> i32 {
    let mx = w.max(n);
    let mn = w.min(n);
    if nw >= mx {
        mn
    } else if nw <= mn {
        mx
    } else {
        w + n - nw
    }
}

fn encode_plane(rc: &mut RangeEncoder, img: &[i32], w: usize, h: usize) {
    let mut rm = ResidualModel::new();
    for y in 0..h {
        for x in 0..w {
            let ww = if x > 0 { img[y * w + x - 1] } else { 0 };
            let n = if y > 0 { img[(y - 1) * w + x] } else { ww };
            let nw = if x > 0 && y > 0 { img[(y - 1) * w + x - 1] } else { n };
            let ne = if x + 1 < w && y > 0 { img[(y - 1) * w + x + 1] } else { n };
            let pred = med_pred(ww, n, nw);
            let grad = (ww - nw).abs() + (n - nw).abs() + (ne - n).abs();
            let ctx = ResidualModel::mag_ctx((grad >> 1) as u32);
            rm.encode(rc, img[y * w + x] - pred, ctx);
        }
    }
}

fn decode_plane(rc: &mut RangeDecoder, w: usize, h: usize) -> Vec<i32> {
    let mut rm = ResidualModel::new();
    let mut img = vec![0i32; w * h];
    for y in 0..h {
        for x in 0..w {
            let ww = if x > 0 { img[y * w + x - 1] } else { 0 };
            let n = if y > 0 { img[(y - 1) * w + x] } else { ww };
            let nw = if x > 0 && y > 0 { img[(y - 1) * w + x - 1] } else { n };
            let ne = if x + 1 < w && y > 0 { img[(y - 1) * w + x + 1] } else { n };
            let pred = med_pred(ww, n, nw);
            let grad = (ww - nw).abs() + (n - nw).abs() + (ne - n).abs();
            let ctx = ResidualModel::mag_ctx((grad >> 1) as u32);
            let r = rm.decode(rc, ctx);
            img[y * w + x] = pred + r;
        }
    }
    img
}

fn u32le(buf: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]])
}

pub fn encode_seat_d(src: &[u8]) -> Option<Vec<u8>> {
    let p = parse_pnm(src);
    if !p.ok {
        return None;
    }
    let npix = p.width * p.height;
    let mut best: Option<Vec<u8>> = None;
    let mut best_ct = 0u8;
    let nct = if p.channels == 3 { 2 } else { 1 };
    for ct in 0..nct {
        let mut rc = RangeEncoder::new();
        if p.channels == 1 {
            let pl: Vec<i32> = src[p.hdr_len..].iter().map(|&b| b as i32).collect();
            encode_plane(&mut rc, &pl, p.width, p.height);
        } else {
            let mut c0 = vec![0i32; npix];
            let mut c1 = vec![0i32; npix];
            let mut c2 = vec![0i32; npix];
            for i in 0..npix {
                let r = src[p.hdr_len + 3 * i] as i32;
                let g = src[p.hdr_len + 3 * i + 1] as i32;
                let b = src[p.hdr_len + 3 * i + 2] as i32;
                if ct == 1 {
                    c0[i] = g;
                    c1[i] = r - g;
                    c2[i] = b - g;
                } else {
                    c0[i] = r;
                    c1[i] = g;
                    c2[i] = b;
                }
            }
            encode_plane(&mut rc, &c0, p.width, p.height);
            encode_plane(&mut rc, &c1, p.width, p.height);
            encode_plane(&mut rc, &c2, p.width, p.height);
        }
        let body = rc.finish();
        if best.as_ref().map(|b| body.len() < b.len()).unwrap_or(true) {
            best = Some(body);
            best_ct = ct as u8;
        }
    }
    let best = best?;
    let mut out = vec![0u8; 14 + p.hdr_len + best.len()];
    out[0] = best_ct;
    out[1] = p.channels as u8;
    out[2..6].copy_from_slice(&(p.width as u32).to_le_bytes());
    out[6..10].copy_from_slice(&(p.height as u32).to_le_bytes());
    out[10..14].copy_from_slice(&(p.hdr_len as u32).to_le_bytes());
    out[14..14 + p.hdr_len].copy_from_slice(&src[..p.hdr_len]);
    out[14 + p.hdr_len..].copy_from_slice(&best);
    Some(out)
}

pub fn decode_seat_d(packed: &[u8], size: usize) -> Result<Vec<u8>, String> {
    if packed.len() < 14 {
        return Err("ResZ MED seat is truncated.".into());
    }
    let ct = packed[0];
    let ch = packed[1] as usize;
    let w = u32le(packed, 2) as usize;
    let h = u32le(packed, 6) as usize;
    let hdr_len = u32le(packed, 10) as usize;
    if ch != 1 && ch != 3 {
        return Err("ResZ MED seat has a bad channel count.".into());
    }
    if 14 + hdr_len > packed.len() {
        return Err("ResZ MED seat is truncated.".into());
    }
    let mut rc = RangeDecoder::new(&packed[14 + hdr_len..]);
    let npix = w * h;
    if hdr_len + npix * ch != size {
        return Err("ResZ MED seat size mismatch.".into());
    }
    let mut out = vec![0u8; size];
    out[..hdr_len].copy_from_slice(&packed[14..14 + hdr_len]);
    if ch == 1 {
        let pl = decode_plane(&mut rc, w, h);
        for i in 0..npix {
            out[hdr_len + i] = pl[i] as u8;
        }
    } else {
        let c0 = decode_plane(&mut rc, w, h);
        let c1 = decode_plane(&mut rc, w, h);
        let c2 = decode_plane(&mut rc, w, h);
        for i in 0..npix {
            let (r, g, b) = if ct == 1 {
                let g = c0[i];
                (c1[i] + g, g, c2[i] + g)
            } else {
                (c0[i], c1[i], c2[i])
            };
            out[hdr_len + 3 * i] = r as u8;
            out[hdr_len + 3 * i + 1] = g as u8;
            out[hdr_len + 3 * i + 2] = b as u8;
        }
    }
    Ok(out)
}
