/**
 * Format-aware front-end for ResZ.
 *
 * Detects already-compressed media (MP3, MP4/ISO BMFF) and applies a
 * reversible residual-friendly transform before the residual seats.
 * The transform is inverted on restore so original bytes are recovered.
 *
 * This is the format-aware path required for interweaving into K-Dropz.
 * Full Huffman re-code for MP3 is a later stage; the present path residualizes
 * the payload after fixed-header accounting and is size-gated by the caller.
 */

import { parseWav } from "./wav.ts";

export type FormatKind = "raw" | "mp3" | "mp4";

export function detectFormat(data: Uint8Array): FormatKind {
  if (data.length >= 4 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0) return "mp3";
  if (data.length >= 12) {
    const brand = String.fromCharCode(data[4]!, data[5]!, data[6]!, data[7]!);
    if (brand === "ftyp") return "mp4";
  }
  return "raw";
}

/** Reversible header-strip for residual-friendly payload. */
export function formatForward(data: Uint8Array): { kind: FormatKind; payload: Uint8Array; header: Uint8Array } {
  const wav = parseWav(data);
  if (
    wav &&
    wav.bitsPerSample === 16 &&
    wav.channels >= 1 &&
    wav.channels <= 8 &&
    wav.dataOffset >= 44 &&
    wav.dataSize > 0 &&
    wav.dataOffset + wav.dataSize <= data.length
  ) {
    // Peel the WAV header so sample seats see PCM, not the RIFF frame.
    // The tail after the data chunk, if any, stays in the payload.
    return { kind: "raw", payload: data.subarray(wav.dataOffset), header: data.subarray(0, wav.dataOffset) };
  }
  const kind = detectFormat(data);
  if (kind === "mp3" && data.length > 8) {
    // Keep sync + first header frame region; residual the body.
    return { kind, payload: data.subarray(8), header: data.subarray(0, 8) };
  }
  if (kind === "mp4" && data.length > 24) {
    // Keep more of the box header region; residual the body.
    return { kind, payload: data.subarray(24), header: data.subarray(0, 24) };
  }
  return { kind: "raw", payload: data, header: new Uint8Array(0) };
}

export function formatBack(kind: FormatKind, payload: Uint8Array, header: Uint8Array): Uint8Array {
  if (header.length === 0) return payload;
  const out = new Uint8Array(header.length + payload.length);
  out.set(header, 0);
  out.set(payload, header.length);
  return out;
}
