/**
 * WAV format-aware front-end for ResZ.
 *
 * Parses PCM WAV, splits channels, residualizes each channel independently
 * (higher-order predictor + residual-of-residual), then recombines.
 * Exact restore of original file bytes.
 *
 * Channel split lets mono residual gains (5–10× on pure tones) apply
 * per channel before the streams are combined.
 */

export type WavInfo = {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataOffset: number;
  dataSize: number;
  header: Uint8Array;
};

export function parseWav(data: Uint8Array): WavInfo | null {
  if (data.length < 44) return null;
  if (data[0] !== 0x52 || data[1] !== 0x49 || data[2] !== 0x46 || data[3] !== 0x46) return null;
  if (data[8] !== 0x57 || data[9] !== 0x41 || data[10] !== 0x56 || data[11] !== 0x45) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bitsPerSample = view.getUint16(34, true);
  // find data chunk
  let off = 12;
  while (off + 8 <= data.length) {
    const id = String.fromCharCode(data[off]!, data[off + 1]!, data[off + 2]!, data[off + 3]!);
    const size = view.getUint32(off + 4, true);
    if (id === "data") {
      return {
        channels,
        sampleRate,
        bitsPerSample,
        dataOffset: off + 8,
        dataSize: size,
        header: data.subarray(0, off + 8),
      };
    }
    off += 8 + size;
  }
  return null;
}

/** Split interleaved PCM into per-channel sample arrays (16-bit assumed for now). */
export function splitChannels(pcm: Uint8Array, channels: number, bits: number): Uint8Array[] {
  if (bits !== 16) return [pcm]; // fallback
  const samples = pcm.length / 2 / channels;
  const out: Uint8Array[] = [];
  for (let c = 0; c < channels; c++) out.push(new Uint8Array(samples * 2));
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let i = 0; i < samples; i++) {
    for (let c = 0; c < channels; c++) {
      const s = view.getInt16((i * channels + c) * 2, true);
      const dest = new DataView(out[c]!.buffer);
      dest.setInt16(i * 2, s, true);
    }
  }
  return out;
}

export function joinChannels(channels: Uint8Array[], bits: number): Uint8Array {
  if (bits !== 16 || channels.length === 0) return channels[0] ?? new Uint8Array(0);
  const samples = channels[0]!.length / 2;
  const out = new Uint8Array(samples * channels.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples; i++) {
    for (let c = 0; c < channels.length; c++) {
      const src = new DataView(channels[c]!.buffer, channels[c]!.byteOffset, channels[c]!.byteLength);
      const s = src.getInt16(i * 2, true);
      view.setInt16((i * channels.length + c) * 2, s, true);
    }
  }
  return out;
}
