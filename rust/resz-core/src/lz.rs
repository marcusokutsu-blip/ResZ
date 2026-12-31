//! Copy-coder matching src/codec.ts lzCompress / lzExpand.

const HASH_BITS: u32 = 16;
const HASH_SIZE: usize = 1 << HASH_BITS;
const MAX_LEN: usize = 65539;
const WINDOW: usize = 65536;
const MIN_MATCH_ROOM: usize = 4;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Effort {
    Flash,
    Tight,
}

pub struct LzOut {
    pub packed: Vec<u8>,
    pub seated: usize,
    pub booked: usize,
}

fn hash_at(src: &[u8], i: usize) -> usize {
    ((src[i] as u32) * 257 + (src[i + 1] as u32) * 8191 + src[i + 2] as u32) as usize & (HASH_SIZE - 1)
}

pub fn lz_compress(src: &[u8], effort: Effort) -> LzOut {
    let n = src.len();
    if n == 0 {
        return LzOut {
            packed: Vec::new(),
            seated: 0,
            booked: 0,
        };
    }
    let mut head = vec![-1i32; HASH_SIZE];
    let mut chain = if effort == Effort::Tight {
        vec![-1i32; WINDOW]
    } else {
        Vec::new()
    };
    let depth = if effort == Effort::Tight { 16 } else { 1 };
    let mut packed = Vec::with_capacity(n + (n >> 7) + 32);
    let mut pos = 0usize;
    let mut lit_start = 0usize;
    let mut seated = 0usize;
    let mut booked = 0usize;

    let insert = |i: usize, head: &mut [i32], chain: &mut [i32]| -> i32 {
        if i + 3 >= n {
            return -1;
        }
        let h = hash_at(src, i);
        let prev = head[h];
        head[h] = i as i32;
        if !chain.is_empty() {
            chain[i & (WINDOW - 1)] = prev;
        }
        prev
    };

    let flush = |from: usize, to: usize, packed: &mut Vec<u8>, booked: &mut usize| {
        let mut off = from;
        while off < to {
            let len = (to - off).min(128);
            packed.push((len - 1) as u8);
            packed.extend_from_slice(&src[off..off + len]);
            off += len;
        }
        *booked += to - from;
    };

    while pos < n {
        let mut best_len = 0usize;
        let mut best_off = 0usize;
        if pos + MIN_MATCH_ROOM <= n {
            let mut cand = insert(pos, &mut head, &mut chain);
            let mut guard = depth;
            let max_len = MAX_LEN.min(n - pos);
            while cand >= 0 && guard > 0 {
                guard -= 1;
                let off = pos as i32 - cand;
                if off <= 0 || off > 65535 {
                    break;
                }
                let mut len = 0usize;
                let c = cand as usize;
                while len < max_len && src[c + len] == src[pos + len] {
                    len += 1;
                }
                if len > best_len {
                    best_len = len;
                    best_off = off as usize;
                    if best_len == max_len || (effort == Effort::Flash && best_len >= 64) {
                        break;
                    }
                }
                if chain.is_empty() {
                    break;
                }
                cand = chain[(cand as usize) & (WINDOW - 1)];
            }
        }
        if best_len >= 4 {
            if pos > lit_start {
                flush(lit_start, pos, &mut packed, &mut booked);
            }
            let extra = best_len - 4;
            if extra < 127 {
                packed.push(0x80 | extra as u8);
            } else {
                packed.push(0x80 | 127);
                let v = (extra - 127) as u16;
                packed.push((v & 255) as u8);
                packed.push((v >> 8) as u8);
            }
            packed.push((best_off & 255) as u8);
            packed.push(((best_off >> 8) & 255) as u8);
            seated += best_len;
            if effort == Effort::Tight {
                let end = pos + best_len;
                for k in (pos + 1)..end {
                    insert(k, &mut head, &mut chain);
                }
            }
            pos += best_len;
            lit_start = pos;
        } else {
            pos += 1;
            if pos - lit_start == 128 {
                flush(lit_start, pos, &mut packed, &mut booked);
                lit_start = pos;
            }
        }
    }
    if pos > lit_start {
        flush(lit_start, pos, &mut packed, &mut booked);
    }
    LzOut {
        packed,
        seated,
        booked,
    }
}

pub fn lz_expand(packed: &[u8], size: usize) -> Result<Vec<u8>, String> {
    let mut out = vec![0u8; size];
    let mut o = 0usize;
    let mut i = 0usize;
    while o < size {
        if i >= packed.len() {
            return Err("ResZ pack is truncated.".into());
        }
        let op = packed[i];
        i += 1;
        if op < 0x80 {
            let len = op as usize + 1;
            if o + len > size || i + len > packed.len() {
                return Err("ResZ literal is out of range.".into());
            }
            out[o..o + len].copy_from_slice(&packed[i..i + len]);
            i += len;
            o += len;
        } else {
            let mut len = (op & 0x7f) as usize + 4;
            if (op & 0x7f) == 127 {
                if i + 2 > packed.len() {
                    return Err("ResZ pack is truncated.".into());
                }
                len += packed[i] as usize | ((packed[i + 1] as usize) << 8);
                i += 2;
            }
            if i + 2 > packed.len() {
                return Err("ResZ pack is truncated.".into());
            }
            let off = packed[i] as usize | ((packed[i + 1] as usize) << 8);
            i += 2;
            if off == 0 || off > o || o + len > size {
                return Err("ResZ match is out of range.".into());
            }
            for k in 0..len {
                out[o + k] = out[o - off + k];
            }
            o += len;
        }
    }
    if i != packed.len() {
        return Err("ResZ pack has trailing bytes.".into());
    }
    Ok(out)
}
