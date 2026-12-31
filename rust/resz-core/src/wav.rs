pub struct WavInfo {
    pub channels: u16,
    pub sample_rate: u32,
    pub bits_per_sample: u16,
    pub data_offset: usize,
    pub data_size: usize,
}

pub fn parse_wav(data: &[u8]) -> Option<WavInfo> {
    if data.len() < 44 {
        return None;
    }
    if &data[0..4] != b"RIFF" || &data[8..12] != b"WAVE" {
        return None;
    }
    let channels = u16::from_le_bytes([data[22], data[23]]);
    let sample_rate = u32::from_le_bytes(data[24..28].try_into().unwrap());
    let bits = u16::from_le_bytes([data[34], data[35]]);
    let mut off = 12usize;
    while off + 8 <= data.len() {
        let size = u32::from_le_bytes(data[off + 4..off + 8].try_into().unwrap()) as usize;
        if &data[off..off + 4] == b"data" {
            return Some(WavInfo {
                channels,
                sample_rate,
                bits_per_sample: bits,
                data_offset: off + 8,
                data_size: size,
            });
        }
        off += 8 + size;
    }
    None
}

fn to_i16(n: i32) -> i32 {
    let mut n = n & 0xffff;
    if n >= 0x8000 {
        n -= 0x10000;
    }
    n
}

pub fn stereo_planes(pcm: &[u8], midside: bool) -> Result<Vec<u8>, String> {
    if pcm.len() % 4 != 0 {
        return Err("Stereo PCM length is not a whole number of frames.".into());
    }
    let frames = pcm.len() / 4;
    let mut out = vec![0u8; pcm.len()];
    for i in 0..frames {
        let mut l = i16::from_le_bytes([pcm[i * 4], pcm[i * 4 + 1]]) as i32;
        let mut r = i16::from_le_bytes([pcm[i * 4 + 2], pcm[i * 4 + 3]]) as i32;
        if midside {
            let side = to_i16(l - r);
            l = to_i16(l - (side >> 1));
            r = side;
        }
        out[i * 2..i * 2 + 2].copy_from_slice(&(l as i16).to_le_bytes());
        let ro = frames * 2 + i * 2;
        out[ro..ro + 2].copy_from_slice(&(r as i16).to_le_bytes());
    }
    Ok(out)
}

pub fn interleave_stereo(planar: &[u8], midside: bool) -> Result<Vec<u8>, String> {
    if planar.len() % 4 != 0 {
        return Err("Planar PCM length is not a whole number of frames.".into());
    }
    let frames = planar.len() / 4;
    let mut out = vec![0u8; planar.len()];
    for i in 0..frames {
        let mut l = i16::from_le_bytes([planar[i * 2], planar[i * 2 + 1]]) as i32;
        let mut r = i16::from_le_bytes([planar[frames * 2 + i * 2], planar[frames * 2 + i * 2 + 1]]) as i32;
        if midside {
            let side = r;
            l = to_i16(l + (side >> 1));
            r = to_i16(l - side);
        }
        out[i * 4..i * 4 + 2].copy_from_slice(&(l as i16).to_le_bytes());
        out[i * 4 + 2..i * 4 + 4].copy_from_slice(&(r as i16).to_le_bytes());
    }
    Ok(out)
}

pub fn format_forward(data: &[u8]) -> (Vec<u8>, Vec<u8>) {
    if let Some(wav) = parse_wav(data) {
        if wav.bits_per_sample == 16
            && wav.channels >= 1
            && wav.channels <= 8
            && wav.data_offset >= 44
            && wav.data_size > 0
            && wav.data_offset + wav.data_size <= data.len()
        {
            return (data[..wav.data_offset].to_vec(), data[wav.data_offset..].to_vec());
        }
    }
    if data.len() >= 4 && data[0] == 0xff && (data[1] & 0xe0) == 0xe0 && data.len() > 8 {
        return (data[..8].to_vec(), data[8..].to_vec());
    }
    if data.len() >= 12 && &data[4..8] == b"ftyp" && data.len() > 24 {
        return (data[..24].to_vec(), data[24..].to_vec());
    }
    (Vec::new(), data.to_vec())
}
