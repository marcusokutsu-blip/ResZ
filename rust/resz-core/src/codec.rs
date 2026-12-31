use crate::deflate::{deflate_raw, inflate_raw};
use crate::lz::{lz_compress, lz_expand, Effort};
use crate::old_seats::{back, flat_back, flat_forward, forward, spread};
use crate::seat_a::{decode_seat_a, encode_seat_a};
use crate::seat_b::{decode_seat_b, encode_seat_b};
use crate::seat_c::{decode_seat_c, encode_seat_c};
use crate::seat_d::{decode_seat_d, encode_seat_d};

pub const ENTROPY: u8 = 0x80;
pub const STAGE2: u8 = 0x40;
pub const STAGE3: u8 = 0x20;
pub const METHOD_RANGE: u8 = 14;
pub const METHOD_LMS: u8 = 15;
pub const METHOD_MIX: u8 = 16;
pub const METHOD_MED: u8 = 17;
pub const METHOD_HYBRID: u8 = 18;
const PHI_FLOOR: f64 = 0.012 * 128.0;
const PURE: [u8; 12] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13];

#[derive(Clone)]
pub struct Compressed {
    pub method: u8,
    pub packed: Vec<u8>,
    pub seated: usize,
    pub booked: usize,
}

pub fn seat_id(method: u8) -> u8 {
    let low = method & 0x7f;
    if (14..=18).contains(&low) {
        low
    } else {
        method & 0x0f
    }
}

pub fn method_name(method: u8) -> &'static str {
    match seat_id(method) {
        0 => "stored",
        1 => "direct",
        2 => "step",
        3 => "lane",
        4 => "split",
        5 => "lag2",
        6 => "lag8",
        7 => "lpc",
        8 => "haar",
        9 => "haar2",
        10 => "flat",
        11 => "pcm1",
        12 => "pcm2",
        13 => "pcm4",
        14 => "range",
        15 => "lms",
        16 => "mix",
        17 => "med",
        18 => "hybrid",
        _ => "stored",
    }
}

fn residual_metrics(residual: &[u8]) -> (f64, f64) {
    let n = residual.len();
    if n == 0 {
        return (1.0, 0.0);
    }
    let mut clear = 0usize;
    let mut acc = 0i32;
    for &v in residual {
        let s = if v < 128 { v as i32 } else { v as i32 - 256 };
        let a = s.abs();
        acc += a;
        if (a as f64) <= PHI_FLOOR {
            clear += 1;
        }
    }
    (clear as f64 / n as f64, acc as f64 / n as f64 / 128.0)
}

fn methods_for(src: &[u8], effort: Effort) -> Vec<u8> {
    if src.len() < 64 {
        return PURE.to_vec();
    }
    if effort == Effort::Tight && src.len() > 1_500_000 {
        return vec![1, 2, 5, 11, 12, 13];
    }
    if effort == Effort::Tight {
        return PURE.to_vec();
    }
    let base = spread(src);
    let mut best = 1u8;
    let mut best_spread = base;
    let sample = &src[..src.len().min(8192)];
    for &method in &PURE {
        if method == 1 {
            continue;
        }
        let score = spread(&forward(sample, method));
        if score < best_spread * 0.85 {
            best_spread = score;
            best = method;
        }
    }
    if best == 1 {
        vec![1]
    } else {
        vec![1, best]
    }
}

fn code_seats(seats: &[u8]) -> Option<Vec<u8>> {
    if seats.len() < 32 {
        return None;
    }
    let coded9 = deflate_raw(seats, 9).ok()?;
    let coded6 = deflate_raw(seats, 6).ok()?;
    let best = if coded9.len() < coded6.len() { coded9 } else { coded6 };
    if best.len() < seats.len() {
        Some(best)
    } else {
        None
    }
}

fn with_entropy(mut c: Compressed) -> Compressed {
    if let Some(coded) = code_seats(&c.packed) {
        c.method |= ENTROPY;
        c.packed = coded;
    }
    c
}

fn consider(best: Compressed, next: Compressed) -> Compressed {
    let scored = with_entropy(next);
    if scored.packed.len() < best.packed.len() {
        scored
    } else {
        best
    }
}

fn try_flat(src: &[u8], effort: Effort) -> Option<Compressed> {
    if src.len() < 64 || src.len() & 1 != 0 {
        return None;
    }
    let flat = flat_forward(src);
    let lz = lz_compress(&flat.residual, effort);
    let mut packed = vec![0u8; 4 + flat.map.len() + lz.packed.len()];
    packed[..4].copy_from_slice(&flat.n_blocks.to_le_bytes());
    packed[4..4 + flat.map.len()].copy_from_slice(&flat.map);
    packed[4 + flat.map.len()..].copy_from_slice(&lz.packed);
    Some(Compressed {
        method: 10,
        packed,
        seated: lz.seated,
        booked: lz.booked,
    })
}

pub fn compress_bytes(src: &[u8], effort: Effort) -> Compressed {
    let _ = residual_metrics(src);
    let mut best = Compressed {
        method: 0,
        packed: src.to_vec(),
        seated: 0,
        booked: src.len(),
    };
    for method in methods_for(src, effort) {
        let residual = forward(src, method);
        let passes: &[Effort] = if effort == Effort::Tight {
            &[Effort::Flash, Effort::Tight]
        } else {
            &[Effort::Flash]
        };
        for &pass in passes {
            let lz = lz_compress(&residual, pass);
            best = consider(
                best,
                Compressed {
                    method,
                    packed: lz.packed,
                    seated: lz.seated,
                    booked: lz.booked,
                },
            );
        }
    }
    if effort == Effort::Tight && src.len() <= 1_500_000 {
        if let Some(flat) = try_flat(src, effort) {
            best = consider(best, flat);
        }
        if let Some(flat) = try_flat(src, Effort::Flash) {
            best = consider(best, flat);
        }
    }

    let stage_seats = if src.len() > 1_500_000 {
        vec![best.method & 0x0f]
    } else {
        methods_for(src, effort)
    };
    let stage2: &[u8] = if src.len() > 1_500_000 {
        &[2, 12]
    } else {
        &[2, 3, 5, 6, 8, 11, 12, 13]
    };
    let passes: &[Effort] = if effort == Effort::Tight {
        &[Effort::Flash, Effort::Tight]
    } else {
        &[Effort::Flash]
    };
    if src.len() > 64 {
        for seat in stage_seats {
            if seat == 0 || seat == 1 || seat == 10 {
                continue;
            }
            let residual = forward(src, seat);
            let mut best2 = 0u8;
            let mut best2_len = usize::MAX;
            for &method2 in stage2 {
                if method2 == seat {
                    continue;
                }
                let residual2 = forward(&residual, method2);
                for &pass in passes {
                    let lz2 = lz_compress(&residual2, pass);
                    let mut prefixed = vec![0u8; 1 + lz2.packed.len()];
                    prefixed[0] = method2;
                    prefixed[1..].copy_from_slice(&lz2.packed);
                    let scored = with_entropy(Compressed {
                        method: seat | STAGE2,
                        packed: prefixed,
                        seated: lz2.seated,
                        booked: lz2.booked,
                    });
                    if scored.packed.len() < best2_len {
                        best2_len = scored.packed.len();
                        best2 = method2;
                    }
                    if scored.packed.len() < best.packed.len() {
                        best = scored;
                    }
                }
            }
            if best2 == 0 || src.len() > 1_500_000 {
                continue;
            }
            let residual2 = forward(&forward(src, seat), best2);
            for &method3 in &[2u8, 5, 8, 12] {
                if method3 == seat || method3 == best2 {
                    continue;
                }
                let residual3 = forward(&residual2, method3);
                for &pass in passes {
                    let lz3 = lz_compress(&residual3, pass);
                    let mut prefixed = vec![0u8; 2 + lz3.packed.len()];
                    prefixed[0] = best2;
                    prefixed[1] = method3;
                    prefixed[2..].copy_from_slice(&lz3.packed);
                    best = consider(
                        best,
                        Compressed {
                            method: seat | STAGE2 | STAGE3,
                            packed: prefixed,
                            seated: lz3.seated,
                            booked: lz3.booked,
                        },
                    );
                }
            }
        }
    }

    if src.len() >= 32 && src.len() <= 8_000_000 {
        if let Some(range) = encode_seat_a(src) {
            best = consider(
                best,
                Compressed {
                    method: METHOD_RANGE,
                    packed: range,
                    seated: 0,
                    booked: src.len(),
                },
            );
        }
    }
    if effort == Effort::Tight && src.len() >= 64 && src.len() <= 8_000_000 {
        if let Some(lms) = encode_seat_b(src) {
            best = consider(
                best,
                Compressed {
                    method: METHOD_LMS,
                    packed: lms,
                    seated: 0,
                    booked: src.len(),
                },
            );
        }
        if let Some(med) = encode_seat_d(src) {
            best = consider(
                best,
                Compressed {
                    method: METHOD_MED,
                    packed: med,
                    seated: 0,
                    booked: src.len(),
                },
            );
        }
    }
    let pnm = src.len() >= 10 && src[0] == b'P' && (src[1] == b'5' || src[1] == b'6');
    if effort == Effort::Tight && !pnm && src.len() >= 32 && src.len() <= 2_000_000 {
        let mix = encode_seat_c(src);
        best = consider(
            best,
            Compressed {
                method: METHOD_MIX,
                packed: mix,
                seated: 0,
                booked: src.len(),
            },
        );
    }
    if best.method & ENTROPY == 0 {
        best = with_entropy(best);
    }
    best
}

fn flat_expand(body: &[u8], size: usize) -> Result<Vec<u8>, String> {
    if body.len() < 4 {
        return Err("ResZ flat seat is truncated.".into());
    }
    let n_blocks = u32::from_le_bytes(body[..4].try_into().unwrap());
    let map_len = ((n_blocks as usize) + 7) >> 3;
    if n_blocks as usize > size + 1 || body.len() < 4 + map_len {
        return Err("ResZ flat seat is truncated.".into());
    }
    let map = &body[4..4 + map_len];
    let residual = lz_expand(&body[4 + map_len..], size)?;
    Ok(flat_back(&residual, map))
}

pub fn decompress_bytes(packed: &[u8], size: usize, method: u8) -> Result<Vec<u8>, String> {
    let inflated;
    let body: &[u8] = if method & ENTROPY != 0 {
        inflated = inflate_raw(packed)?;
        &inflated
    } else {
        packed
    };
    let has_stage2 = method & STAGE2 != 0;
    let has_stage3 = method & STAGE3 != 0;
    let seat = seat_id(method);
    if seat == 0 {
        if body.len() != size {
            return Err("Stored ResZ block has the wrong length.".into());
        }
        return Ok(body.to_vec());
    }
    if seat == 10 {
        if has_stage2 || has_stage3 {
            return Err("ResZ flat seat has no outer residual.".into());
        }
        return flat_expand(body, size);
    }
    if seat == METHOD_RANGE {
        return decode_seat_a(body, size);
    }
    if seat == METHOD_LMS {
        return decode_seat_b(body, size);
    }
    if seat == METHOD_MIX {
        return Ok(decode_seat_c(body, size));
    }
    if seat == METHOD_MED {
        return decode_seat_d(body, size);
    }
    if seat == METHOD_HYBRID {
        return Err("Hybrid LOSSY blocks are opened at the pack layer.".into());
    }
    if seat < 1 || seat > 13 {
        return Err("Unknown ResZ method.".into());
    }
    let recovered = if has_stage3 {
        if body.len() < 2 {
            return Err("ResZ stage3 truncated.".into());
        }
        let method2 = body[0];
        let method3 = body[1];
        let mut r = lz_expand(&body[2..], size)?;
        r = back(&r, method3);
        back(&r, method2)
    } else if has_stage2 {
        if body.is_empty() {
            return Err("ResZ stage2 truncated.".into());
        }
        let method2 = body[0];
        let r = lz_expand(&body[1..], size)?;
        back(&r, method2)
    } else {
        lz_expand(body, size)?
    };
    Ok(back(&recovered, seat))
}

pub fn fnv32(data: &[u8]) -> u32 {
    let mut h = 0x811c9dc5u32;
    for &b in data {
        h ^= b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}
