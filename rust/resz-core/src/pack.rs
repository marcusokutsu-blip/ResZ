use crate::codec::{compress_bytes, decompress_bytes, fnv32, method_name, seat_id, METHOD_HYBRID};
use crate::hybrid::{decode_hybrid, encode_hybrid};
use crate::lz::Effort;
use crate::wav::{format_forward, interleave_stereo, parse_wav, stereo_planes};

pub const MAX_FILE_BYTES: usize = 0x4000_0000;
pub const MAX_PACK_BYTES: usize = MAX_FILE_BYTES;
pub const MAX_FILES: usize = 24;
const MAGIC: [u8; 4] = [0x52, 0x53, 0x5a, 0x31];
const FLAG_FORMAT: u8 = 0x01;
const FLAG_LOSSY: u8 = 0x02;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PackEffort {
    Flash,
    Tight,
    Hybrid,
}

pub struct PackedFile {
    pub name: String,
    pub data: Vec<u8>,
}

pub struct PackReport {
    pub name: String,
    pub original: usize,
    pub packed: usize,
    pub method: &'static str,
    pub front: &'static str,
    pub seated: usize,
    pub booked: usize,
    pub lossy: bool,
}

pub struct Bundle {
    pub bytes: Vec<u8>,
    pub files: Vec<PackReport>,
}

pub fn safe_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("file");
    let mut clean = String::new();
    let mut prev_bad = false;
    for ch in base.chars() {
        let ok = ch.is_ascii_alphanumeric() || ch == '_' || ch == '.' || ch == '-' || ch == ' ' || ch == '(' || ch == ')' || ch == '[' || ch == ']';
        if ok {
            clean.push(ch);
            prev_bad = false;
        } else if !prev_bad {
            clean.push('_');
            prev_bad = true;
        }
        if clean.len() >= 120 {
            break;
        }
    }
    if clean.is_empty() { "file".into() } else { clean.chars().take(120).collect() }
}

fn prefix_pack(header: &[u8], body: &[u8], mode: u8) -> Vec<u8> {
    let extra = if mode != 0 { 1 } else { 0 };
    let mut pref = vec![0u8; 2 + extra + header.len() + body.len()];
    let h = (header.len() as u16) | if mode != 0 { 0x8000 } else { 0 };
    pref[0] = (h & 255) as u8;
    pref[1] = (h >> 8) as u8;
    let mut o = 2;
    if mode != 0 {
        pref[o] = mode;
        o += 1;
    }
    pref[o..o + header.len()].copy_from_slice(header);
    pref[o + header.len()..].copy_from_slice(body);
    pref
}

pub fn pack_files(files: &[(String, Vec<u8>)], effort: PackEffort) -> Result<Bundle, String> {
    if files.is_empty() {
        return Err("Add a file first.".into());
    }
    if files.len() > MAX_FILES {
        return Err(format!("ResZ packs up to {MAX_FILES} files at a time."));
    }
    let mut original = 0usize;
    for (name, data) in files {
        if data.len() > MAX_FILE_BYTES {
            return Err(format!("{name} is over the {} MiB file limit.", MAX_FILE_BYTES >> 20));
        }
        original += data.len();
        if original > MAX_PACK_BYTES {
            return Err(format!("A ResZ pack holds up to {} MiB.", MAX_PACK_BYTES >> 20));
        }
    }
    let mut reports = Vec::new();
    let mut payload = Vec::new();
    for (name, data) in files {
        let name = safe_name(name);
        let name_bytes = name.as_bytes();
        if name_bytes.len() > 180 {
            return Err(format!("{name} has a name that is too long."));
        }
        let mut method = 0u8;
        let mut method_label = "stored";
        let mut front = "none";
        let mut seated = 0usize;
        let mut booked = data.len();
        let mut flags = 0u8;
        let mut checksum = fnv32(data);
        let mut lossy = false;
        let final_packed;
        if effort == PackEffort::Hybrid {
            let (packed, wav) = encode_hybrid(data, 24)?;
            method = METHOD_HYBRID;
            method_label = "hybrid";
            final_packed = packed;
            flags = FLAG_LOSSY;
            checksum = fnv32(&wav);
            lossy = true;
        } else {
            let lz_effort = if effort == PackEffort::Tight { Effort::Tight } else { Effort::Flash };
            let (header, body) = format_forward(data);
            let mut compressed = compress_bytes(&body, lz_effort);
            let mut packed = if header.is_empty() {
                compressed.packed.clone()
            } else {
                prefix_pack(&header, &compressed.packed, 0)
            };
            if let Some(wav) = parse_wav(data) {
                if wav.bits_per_sample == 16
                    && wav.channels == 2
                    && wav.data_size == body.len()
                    && wav.data_size % 4 == 0
                    && !header.is_empty()
                {
                    for (cand, mode, label) in [(false, 1u8, "planar"), (true, 2u8, "midside")] {
                        let planes = stereo_planes(&body, cand)?;
                        let seated_try = compress_bytes(&planes, lz_effort);
                        let cand_packed = prefix_pack(&header, &seated_try.packed, mode);
                        if cand_packed.len() < packed.len() {
                            compressed = seated_try;
                            packed = cand_packed;
                            front = label;
                        }
                    }
                }
            }
            method = compressed.method;
            method_label = method_name(compressed.method);
            seated = compressed.seated;
            booked = compressed.booked;
            if !header.is_empty() {
                flags |= FLAG_FORMAT;
            }
            final_packed = packed;
        }
        let mut rec = Vec::new();
        rec.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        rec.extend_from_slice(name_bytes);
        rec.extend_from_slice(&(data.len() as u32).to_le_bytes());
        rec.extend_from_slice(&checksum.to_le_bytes());
        rec.push(method);
        rec.push(flags);
        rec.extend_from_slice(&(final_packed.len() as u32).to_le_bytes());
        payload.extend_from_slice(&rec);
        payload.extend_from_slice(&final_packed);
        reports.push(PackReport {
            name,
            original: data.len(),
            packed: final_packed.len(),
            method: method_label,
            front,
            seated,
            booked,
            lossy,
        });
    }
    let mut out = vec![0u8; 8 + payload.len()];
    out[..4].copy_from_slice(&MAGIC);
    out[4] = 2;
    out[5] = if effort == PackEffort::Hybrid { FLAG_LOSSY } else { 0 };
    out[6] = (files.len() & 255) as u8;
    out[7] = ((files.len() >> 8) & 255) as u8;
    out[8..].copy_from_slice(&payload);
    let opened = open_pack(&out)?;
    if opened.len() != files.len() {
        return Err("ResZ restore check failed.".into());
    }
    if effort != PackEffort::Hybrid {
        for i in 0..files.len() {
            if fnv32(&opened[i].data) != fnv32(&files[i].1) {
                return Err("ResZ restore check failed.".into());
            }
        }
    }
    Ok(Bundle { bytes: out, files: reports })
}

pub fn open_pack(bytes: &[u8]) -> Result<Vec<PackedFile>, String> {
    if bytes.len() < 4 || bytes[..4] != MAGIC {
        return Err("This is not a ResZ pack.".into());
    }
    if bytes.len() < 8 {
        return Err("ResZ pack is truncated.".into());
    }
    let version = bytes[4];
    if version != 1 && version != 2 {
        return Err("This ResZ pack needs a newer reader.".into());
    }
    let count = bytes[6] as usize | ((bytes[7] as usize) << 8);
    if count < 1 || count > MAX_FILES {
        return Err("ResZ pack has a bad file count.".into());
    }
    let mut files = Vec::new();
    let mut p = 8usize;
    let mut claimed = 0usize;
    let rec_tail = if version == 2 { 14 } else { 13 };
    for _ in 0..count {
        if p + 2 > bytes.len() {
            return Err("ResZ pack is truncated.".into());
        }
        let name_len = u16::from_le_bytes([bytes[p], bytes[p + 1]]) as usize;
        p += 2;
        if name_len > 180 || p + name_len + rec_tail > bytes.len() {
            return Err("ResZ pack is truncated.".into());
        }
        let name = safe_name(std::str::from_utf8(&bytes[p..p + name_len]).unwrap_or("file"));
        p += name_len;
        if p + rec_tail > bytes.len() {
            return Err("ResZ pack is truncated.".into());
        }
        let size = u32::from_le_bytes(bytes[p..p + 4].try_into().unwrap()) as usize;
        let sum = u32::from_le_bytes(bytes[p + 4..p + 8].try_into().unwrap());
        let method = bytes[p + 8];
        let (flags, packed_len) = if version == 2 {
            (bytes[p + 9], u32::from_le_bytes(bytes[p + 10..p + 14].try_into().unwrap()) as usize)
        } else {
            (0, u32::from_le_bytes(bytes[p + 9..p + 13].try_into().unwrap()) as usize)
        };
        p += rec_tail;
        claimed += size;
        if size > MAX_FILE_BYTES || claimed > MAX_PACK_BYTES || p + packed_len > bytes.len() {
            return Err("ResZ block is out of range.".into());
        }
        let packed = &bytes[p..p + packed_len];
        p += packed_len;
        let lossy = version == 2 && flags & FLAG_LOSSY != 0;
        let has_format = if version == 2 { flags & FLAG_FORMAT != 0 } else { method & 0x10 != 0 };
        let codec_method = if version == 2 { method } else { method & !0x10 };
        let data = if lossy || seat_id(codec_method) == METHOD_HYBRID {
            decode_hybrid(packed)?
        } else if has_format {
            if packed.len() < 2 {
                return Err("ResZ format prefix truncated.".into());
            }
            let mut h_len = packed[0] as usize | ((packed[1] as usize) << 8);
            let mut cursor = 2usize;
            let mut mode = 0u8;
            if h_len & 0x8000 != 0 {
                h_len &= 0x7fff;
                if packed.len() < 3 {
                    return Err("ResZ format prefix truncated.".into());
                }
                mode = packed[2];
                cursor = 3;
            }
            if cursor + h_len > packed.len() {
                return Err("ResZ format prefix truncated.".into());
            }
            let header = &packed[cursor..cursor + h_len];
            let body = &packed[cursor + h_len..];
            let payload_size = size.checked_sub(h_len).ok_or("ResZ format prefix truncated.")?;
            let mut payload = decompress_bytes(body, payload_size, codec_method)?;
            if mode == 1 {
                payload = interleave_stereo(&payload, false)?;
            } else if mode == 2 {
                payload = interleave_stereo(&payload, true)?;
            } else if mode != 0 {
                return Err("ResZ stereo front-end is unknown.".into());
            }
            let mut full = Vec::with_capacity(header.len() + payload.len());
            full.extend_from_slice(header);
            full.extend_from_slice(&payload);
            full
        } else {
            decompress_bytes(packed, size, codec_method)?
        };
        if fnv32(&data) != sum {
            return Err(format!("{name} failed its restore check."));
        }
        files.push(PackedFile { name, data });
    }
    if p != bytes.len() {
        return Err("ResZ pack has trailing bytes.".into());
    }
    Ok(files)
}

pub struct ReleasePack {
    pub name: String,
    pub bytes: Vec<u8>,
}
pub struct Release {
    pub source: String,
    pub bytes: usize,
    pub fnv: u32,
    pub packs: Vec<ReleasePack>,
}

pub fn pack_release(source_name: &str, data: &[u8], effort: PackEffort, file_cap: usize, pack_cap: usize, pack_bytes: usize) -> Result<Release, String> {
    if file_cap < 1 || pack_cap < 1 || pack_bytes < 1 {
        return Err("ResZ release caps must be positive.".into());
    }
    let stem = source_name.rsplit(['/', '\\']).next().unwrap_or("file").to_string();
    let mut slices = Vec::new();
    let mut offset = 0usize;
    let mut index = 0usize;
    if data.is_empty() {
        slices.push((format!("{stem}.00000"), Vec::new()));
    }
    while offset < data.len() {
        let end = (offset + file_cap).min(data.len());
        slices.push((format!("{stem}.{index:05}"), data[offset..end].to_vec()));
        offset = end;
        index += 1;
    }
    let mut packs = Vec::new();
    let mut start = 0usize;
    let mut pack_index = 0usize;
    while start < slices.len() {
        let mut end = start;
        let mut bytes = 0usize;
        while end < slices.len() && end - start < pack_cap {
            let next = slices[end].1.len();
            if bytes > 0 && bytes + next > pack_bytes {
                break;
            }
            if next > pack_bytes {
                return Err(format!("{} is over the pack cap.", slices[end].0));
            }
            bytes += next;
            end += 1;
        }
        let bundle = pack_files(&slices[start..end], effort)?;
        packs.push(ReleasePack {
            name: format!("{stem}.{pack_index:03}.resz"),
            bytes: bundle.bytes,
        });
        start = end;
        pack_index += 1;
    }
    Ok(Release {
        source: stem,
        bytes: data.len(),
        fnv: fnv32(data),
        packs,
    })
}

pub fn open_release(packs: &[Vec<u8>]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    for pack in packs {
        for file in open_pack(pack)? {
            out.extend_from_slice(&file.data);
        }
    }
    Ok(out)
}
