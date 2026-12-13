import {
  compressBytes,
  decompressBytes,
  fnv32,
  methodName,
  type Effort,
  type MethodName,
} from "./codec.ts";
import { formatForward, formatBack } from "./format.ts";
import { interleaveStereo, parseWav, stereoPlanes } from "./wav.ts";

export const MAX_FILE_BYTES = 0x4000_0000;
export const MAX_PACK_BYTES = MAX_FILE_BYTES;
export const MAX_FILES = 24;

const MAGIC = [0x52, 0x53, 0x5a, 0x31]; // RSZ1

export type PackReport = {
  name: string;
  original: number;
  packed: number;
  method: MethodName;
  /** ShinWav front-end, kept only when it strictly shrinks a 16-bit stereo WAV. */
  front: "none" | "planar" | "midside";
  seated: number;
  booked: number;
};

export type OpenedFile = {
  name: string;
  data: Uint8Array;
};

export type Bundle = {
  bytes: Uint8Array;
  files: PackReport[];
  original: number;
  packed: number;
  /** Milliseconds to seat the pack. */
  packMs: number;
  /** Milliseconds to restore and check it. */
  restoreMs: number;
};

export function isResz(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && MAGIC.every((b, i) => bytes[i] === b);
}

export function safeName(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "file";
  const clean = base.replace(/[^\w.\- ()[\]]+/g, "_").slice(0, 120);
  return clean.length > 0 ? clean : "file";
}

function u16(view: DataView, offset: number, value: number) {
  view.setUint16(offset, value, true);
}

function u32(view: DataView, offset: number, value: number) {
  view.setUint32(offset, value, true);
}

function prefixPack(header: Uint8Array, body: Uint8Array, mode: number): Uint8Array {
  const extra = mode ? 1 : 0;
  const pref = new Uint8Array(2 + extra + header.length + body.length);
  const h = header.length | (mode ? 0x8000 : 0);
  pref[0] = h & 255;
  pref[1] = (h >>> 8) & 255;
  let o = 2;
  if (mode) pref[o++] = mode;
  pref.set(header, o);
  pref.set(body, o + header.length);
  return pref;
}

export function packFiles(
  files: { name: string; data: Uint8Array }[],
  effort: Effort = "flash",
): Bundle {
  if (files.length === 0) throw new Error("Add a file first.");
  if (files.length > MAX_FILES) throw new Error(`ResZ packs up to ${MAX_FILES} files at a time.`);

  let original = 0;
  for (const file of files) {
    if (file.data.length > MAX_FILE_BYTES) {
      throw new Error(`${file.name} is over the ${MAX_FILE_BYTES >>> 20} MiB file limit.`);
    }
    original += file.data.length;
    if (original > MAX_PACK_BYTES) {
      throw new Error(`A ResZ pack holds up to ${MAX_PACK_BYTES >>> 20} MiB.`);
    }
  }

  const reports: PackReport[] = [];
  const parts: Uint8Array[] = [];
  let packMs = 0;

  for (const file of files) {
    const name = safeName(file.name);
    const nameBytes = new TextEncoder().encode(name);
    if (nameBytes.length > 180) throw new Error(`${file.name} has a name that is too long.`);
    const t0 = now();
    const fmt = formatForward(file.data);
    let compressed = compressBytes(fmt.payload, effort);
    let front: PackReport["front"] = "none";
    let finalPacked = fmt.header.length > 0 ? prefixPack(fmt.header, compressed.packed, 0) : compressed.packed;
    const wav = parseWav(file.data);
    if (
      wav &&
      wav.bitsPerSample === 16 &&
      wav.channels === 2 &&
      wav.dataSize === fmt.payload.length &&
      wav.dataSize % 4 === 0 &&
      fmt.header.length > 0
    ) {
      for (const candidate of ["planar", "midside"] as const) {
        const planes = stereoPlanes(fmt.payload, candidate);
        const seated = compressBytes(planes, effort);
        const packed = prefixPack(fmt.header, seated.packed, candidate === "planar" ? 1 : 2);
        if (packed.length < finalPacked.length) {
          compressed = seated;
          finalPacked = packed;
          front = candidate;
        }
      }
    }
    packMs += now() - t0;
    const finalMethod = fmt.header.length > 0 ? compressed.method | 0x10 : compressed.method;
    const header = new Uint8Array(2 + nameBytes.length + 4 + 4 + 1 + 4);
    const view = new DataView(header.buffer);
    u16(view, 0, nameBytes.length);
    header.set(nameBytes, 2);
    let p = 2 + nameBytes.length;
    u32(view, p, file.data.length);
    u32(view, p + 4, fnv32(file.data));
    header[p + 8] = finalMethod;
    u32(view, p + 9, finalPacked.length);
    parts.push(header, finalPacked);
    reports.push({
      name,
      original: file.data.length,
      packed: finalPacked.length,
      method: compressed.methodName,
      front,
      seated: compressed.seated,
      booked: compressed.booked,
    });
  }

  const payload = concat(parts);
  const out = new Uint8Array(8 + payload.length);
  out.set(MAGIC, 0);
  out[4] = 1;
  out[5] = 0;
  out[6] = files.length & 255;
  out[7] = (files.length >>> 8) & 255;
  out.set(payload, 8);

  const restoreStarted = now();
  const opened = openPack(out);
  if (opened.length !== files.length) throw new Error("ResZ restore check failed.");
  for (let i = 0; i < files.length; i++) {
    if (fnv32(opened[i]!.data) !== fnv32(files[i]!.data)) {
      throw new Error("ResZ restore check failed.");
    }
  }
  const restoreMs = now() - restoreStarted;

  return {
    bytes: out,
    files: reports,
    original,
    packed: out.length,
    packMs,
    restoreMs,
  };
}

export function openPack(bytes: Uint8Array): OpenedFile[] {
  if (!isResz(bytes)) throw new Error("This is not a ResZ pack.");
  if (bytes.length < 8) throw new Error("ResZ pack is truncated.");
  if (bytes[4] !== 1) throw new Error("This ResZ pack needs a newer reader.");
  const count = bytes[6]! | (bytes[7]! << 8);
  if (count < 1 || count > MAX_FILES) throw new Error("ResZ pack has a bad file count.");

  const files: OpenedFile[] = [];
  let p = 8;
  let claimed = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  for (let n = 0; n < count; n++) {
    if (p + 2 > bytes.length) throw new Error("ResZ pack is truncated.");
    const nameLen = view.getUint16(p, true);
    p += 2;
    if (nameLen > 180 || p + nameLen + 13 > bytes.length) throw new Error("ResZ pack is truncated.");
    const name = safeName(new TextDecoder().decode(bytes.subarray(p, p + nameLen)));
    p += nameLen;
    const size = view.getUint32(p, true);
    const sum = view.getUint32(p + 4, true);
    const method = bytes[p + 8]!;
    const packedLen = view.getUint32(p + 9, true);
    p += 13;
    claimed += size;
    if (size > MAX_FILE_BYTES || claimed > MAX_PACK_BYTES || p + packedLen > bytes.length) {
      throw new Error("ResZ block is out of range.");
    }
    const packed = bytes.subarray(p, p + packedLen);
    p += packedLen;
    let data: Uint8Array;
    if (method & 0x10) {
      if (packed.length < 2) throw new Error("ResZ format prefix truncated.");
      let hLen = packed[0]! | (packed[1]! << 8);
      let cursor = 2;
      let mode = 0;
      if (hLen & 0x8000) {
        hLen &= 0x7fff;
        if (packed.length < 3) throw new Error("ResZ format prefix truncated.");
        mode = packed[2]!;
        cursor = 3;
      }
      if (cursor + hLen > packed.length) throw new Error("ResZ format prefix truncated.");
      const header = packed.subarray(cursor, cursor + hLen);
      const body = packed.subarray(cursor + hLen);
      const payloadSize = size - hLen;
      let payload = decompressBytes(body, payloadSize, method & ~0x10);
      if (mode === 1) payload = interleaveStereo(payload, "planar");
      else if (mode === 2) payload = interleaveStereo(payload, "midside");
      else if (mode !== 0) throw new Error("ResZ stereo front-end is unknown.");
      data = formatBack("raw", payload, header);
    } else {
      data = decompressBytes(packed, size, method);
    }
    if (fnv32(data) !== sum) throw new Error(`${name} failed its restore check.`);
    files.push({ name, data });
  }
  if (p !== bytes.length) throw new Error("ResZ pack has trailing bytes.");
  return files;
}

export function labelFor(method: MethodName): string {
  if (method === "stored") return "Stored";
  if (method === "direct") return "Direct seat";
  if (method === "step") return "Step residual";
  if (method === "lane") return "Lane residual";
  if (method === "lag2") return "Lag-2 residual";
  if (method === "lag8") return "Lag-8 residual";
  if (method === "lpc") return "LPC residual";
  if (method === "haar") return "Haar scale";
  if (method === "haar2") return "Haar two-scale";
  if (method === "flat") return "Flatten-amplify";
  if (method === "pcm1") return "PCM step";
  if (method === "pcm2") return "PCM channel";
  if (method === "pcm4") return "PCM order-2";
  return "Split residual";
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const part of parts) n += part.length;
  const out = new Uint8Array(n);
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export { methodName };
