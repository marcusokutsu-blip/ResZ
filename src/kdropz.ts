/**
 * Residual-token interface for K-Dropz / Residual Equivalence.
 *
 * A residual token is serialized, optionally format-aware transformed,
 * then compressed with multi-stage ResZ. Restore reverses the dual
 * inverse and the format transform so the original token bytes return.
 *
 * Compression is another residual call under the four maps.
 */

import { compressBytes, decompressBytes, type Effort } from "./codec.ts";
import { formatForward, formatBack, type FormatKind } from "./format.ts";

export type ResidualTokenBytes = {
  map: number;
  residual: Uint8Array;
  booked: Uint8Array;
};

export function serializeToken(tok: ResidualTokenBytes): Uint8Array {
  const head = new Uint8Array(5);
  head[0] = tok.map & 3;
  const view = new DataView(head.buffer);
  view.setUint16(1, tok.residual.length, true);
  view.setUint16(3, tok.booked.length, true);
  const out = new Uint8Array(5 + tok.residual.length + tok.booked.length);
  out.set(head, 0);
  out.set(tok.residual, 5);
  out.set(tok.booked, 5 + tok.residual.length);
  return out;
}

export function deserializeToken(buf: Uint8Array): ResidualTokenBytes {
  if (buf.length < 5) throw new Error("token truncated");
  const map = buf[0]! & 3;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const rLen = view.getUint16(1, true);
  const bLen = view.getUint16(3, true);
  if (buf.length < 5 + rLen + bLen) throw new Error("token truncated");
  return {
    map,
    residual: buf.subarray(5, 5 + rLen),
    booked: buf.subarray(5 + rLen, 5 + rLen + bLen),
  };
}

export type TokenSeat = {
  packed: Uint8Array;
  /** Fraction of residual bytes inside Φ_floor. */
  reconstructible: number;
  /** Mean absolute residual byte / 128. */
  phiInt: number;
  /** Packed payload bytes / original payload bytes. Lower is smaller. */
  ratio: number;
  method: number;
};

function layoutToken(tok: ResidualTokenBytes, effort: Effort): TokenSeat {
  const bytes = serializeToken(tok);
  const fmt = formatForward(bytes);
  const c = compressBytes(fmt.payload, effort);
  const header = fmt.header;
  const out = new Uint8Array(1 + 2 + header.length + 4 + 1 + 4 + c.packed.length);
  out[0] = fmt.kind === "mp3" ? 1 : fmt.kind === "mp4" ? 2 : 0;
  const view = new DataView(out.buffer);
  view.setUint16(1, header.length, true);
  out.set(header, 3);
  let p = 3 + header.length;
  view.setUint32(p, fmt.payload.length, true);
  p += 4;
  out[p] = c.method;
  view.setUint32(p + 1, c.packed.length, true);
  out.set(c.packed, p + 5);
  return {
    packed: out,
    reconstructible: c.reconstructible,
    phiInt: c.phiInt,
    ratio: fmt.payload.length === 0 ? 1 : c.packed.length / fmt.payload.length,
    method: c.method,
  };
}

/** Measured residual seat. η is `reconstructible` (joint fraction under Φ_floor). */
export function seatToken(tok: ResidualTokenBytes, effort: Effort = "tight"): TokenSeat {
  return layoutToken(tok, effort);
}

export function compressToken(tok: ResidualTokenBytes, effort: Effort = "tight"): Uint8Array {
  return layoutToken(tok, effort).packed;
}

export function decompressToken(packed: Uint8Array): ResidualTokenBytes {
  if (packed.length < 12) throw new Error("kdropz pack truncated");
  const kindCode = packed[0]!;
  const kind: FormatKind = kindCode === 1 ? "mp3" : kindCode === 2 ? "mp4" : "raw";
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const hLen = view.getUint16(1, true);
  const header = packed.subarray(3, 3 + hLen);
  let p = 3 + hLen;
  const payloadSize = view.getUint32(p, true);
  p += 4;
  const method = packed[p]!;
  const pLen = view.getUint32(p + 1, true);
  const body = packed.subarray(p + 5, p + 5 + pLen);
  const payload = decompressBytes(body, payloadSize, method);
  const full = formatBack(kind, payload, header);
  return deserializeToken(full);
}
