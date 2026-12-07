/** Chunk a pack for a reliable peer channel. Bytes stay off the server. */

export const CHUNK_BYTES = 6000;

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type ShareMeta = {
  k: "meta";
  id: string;
  name: string;
  size: number;
  files: number;
  n: number;
};

export type ShareChunk = {
  k: "chunk";
  id: string;
  i: number;
  d: string;
};

export type ShareDone = { k: "done"; id: string };

export type ShareMessage = ShareMeta | ShareChunk | ShareDone;

export function roomCode(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const b of bytes) code += ALPHABET[b! % ALPHABET.length];
  return code;
}

export function isRoomCode(value: string): boolean {
  return /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(value.trim().toUpperCase());
}

export function normalizeCode(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 6);
}

export function peerId(): string {
  return `r${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
}

export function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function chunkCount(size: number): number {
  if (size <= 0) return 0;
  return Math.ceil(size / CHUNK_BYTES);
}

export function chunkSlice(bytes: Uint8Array, index: number): Uint8Array {
  const start = index * CHUNK_BYTES;
  return bytes.subarray(start, Math.min(bytes.length, start + CHUNK_BYTES));
}

export function assembleChunks(size: number, parts: readonly (string | undefined)[]): Uint8Array {
  const out = new Uint8Array(size);
  let o = 0;
  for (const part of parts) {
    if (!part) throw new Error("The transfer is missing a piece.");
    const bytes = b64ToBytes(part);
    if (o + bytes.length > size) throw new Error("The transfer ran past its size.");
    out.set(bytes, o);
    o += bytes.length;
  }
  if (o !== size) throw new Error("The transfer ended short.");
  return out;
}

export function isShareMessage(value: unknown): value is ShareMessage {
  if (!value || typeof value !== "object") return false;
  const k = (value as { k?: unknown }).k;
  return k === "meta" || k === "chunk" || k === "done";
}
