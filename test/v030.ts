import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fnv32 } from "../src/codec.ts";
import { encodeHybridWav } from "../src/hybrid.ts";
import { openPack, packFiles } from "../src/pack.ts";

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function roundtrip(name: string, data: Uint8Array, effort: "flash" | "tight" = "tight") {
  const bundle = packFiles([{ name, data }], effort);
  const opened = openPack(bundle.bytes);
  assert.equal(opened.length, 1);
  assert.equal(opened[0]!.name, name);
  assert.equal(sha256(opened[0]!.data), sha256(data), `${name} ${effort} restore`);
  assert.equal(bundle.files[0]!.lossy, false);
  return bundle;
}

function wavPcm(samples: number, channels: number, fill: (i: number, ch: number) => number): Uint8Array {
  const data = new Uint8Array(44 + samples * 2 * channels);
  const view = new DataView(data.buffer);
  data.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + samples * 2 * channels, true);
  data.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 16000 * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  data.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, samples * 2 * channels, true);
  for (let i = 0; i < samples; i++) {
    for (let c = 0; c < channels; c++) {
      const s = Math.max(-32767, Math.min(32767, Math.round(fill(i, c))));
      view.setInt16(44 + (i * channels + c) * 2, s, true);
    }
  }
  return data;
}

function pnm(kind: 5 | 6, w: number, h: number, fill: (i: number) => number): Uint8Array {
  const header = new TextEncoder().encode(`P${kind}\n${w} ${h}\n255\n`);
  const ch = kind === 5 ? 1 : 3;
  const out = new Uint8Array(header.length + w * h * ch);
  out.set(header, 0);
  for (let i = 0; i < w * h * ch; i++) out[header.length + i] = fill(i) & 255;
  return out;
}

function v1StoredPack(name: string, data: Uint8Array): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const out = new Uint8Array(8 + 2 + nameBytes.length + 13 + data.length);
  out.set([0x52, 0x53, 0x5a, 0x31], 0);
  out[4] = 1;
  out[5] = 0;
  out[6] = 1;
  out[7] = 0;
  const view = new DataView(out.buffer);
  view.setUint16(8, nameBytes.length, true);
  out.set(nameBytes, 10);
  let p = 10 + nameBytes.length;
  view.setUint32(p, data.length, true);
  view.setUint32(p + 4, fnv32(data), true);
  out[p + 8] = 0;
  view.setUint32(p + 9, data.length, true);
  out.set(data, p + 13);
  return out;
}

roundtrip("empty.bin", new Uint8Array(0));
roundtrip("tiny.bin", new Uint8Array([1, 2, 3]));
roundtrip("one.bin", new Uint8Array([42]));

const rnd = new Uint8Array(512);
for (let i = 0; i < rnd.length; i++) rnd[i] = (Math.imul(i + 1, 1103515245) >>> 16) & 255;
roundtrip("random.bin", rnd);

const text = new TextEncoder().encode("ResZ context mix holds the line.\n".repeat(80));
const textPack = roundtrip("notes.txt", text);
assert.ok(textPack.packed < text.length);

const csv = new TextEncoder().encode(
  "t,sensor,value\n" + Array.from({ length: 200 }, (_, i) => `${i},SEN-${i % 8},${(20 + (i % 5) * 0.5).toFixed(1)}`).join("\n"),
);
roundtrip("telemetry.csv", csv);

const log = new TextEncoder().encode(
  Array.from({ length: 120 }, (_, i) => `10.0.0.${i % 9} - - [01/Jan/2026:00:00:${String(i % 60).padStart(2, "0")} +0000] "GET /api/v1/status HTTP/1.1" 200 512`).join("\n"),
);
roundtrip("server.log", log);

const mono = wavPcm(2400, 1, (i) => Math.sin(i / 11) * 9000 + Math.sin(i / 5) * 1500);
const stereo = wavPcm(2400, 2, (i, ch) => Math.sin(i / (ch === 0 ? 11 : 17)) * 8000);
roundtrip("mono.wav", mono);
roundtrip("stereo.wav", stereo);

const pgm = pnm(5, 32, 24, (i) => (i * 3 + (i >> 5)) & 255);
const ppm = pnm(6, 32, 24, (i) => (i * 5 + (i % 17)) & 255);
roundtrip("gray.pgm", pgm);
roundtrip("rgb.ppm", ppm);

const v1 = v1StoredPack("legacy.txt", text);
const openedV1 = openPack(v1);
assert.equal(openedV1[0]!.name, "legacy.txt");
assert.equal(sha256(openedV1[0]!.data), sha256(text));

const hybridSrc = wavPcm(8000, 2, (i, ch) => Math.sin((2 * Math.PI * (ch === 0 ? 220 : 330) * i) / 16000) * 12000);
const hybrid = packFiles([{ name: "hybrid.wav", data: hybridSrc }], "hybrid");
assert.equal(hybrid.files[0]!.lossy, true);
assert.equal(hybrid.files[0]!.method, "hybrid");
assert.equal(hybrid.bytes[4], 2);
assert.equal(hybrid.bytes[5] & 0x02, 0x02);
const openedH = openPack(hybrid.bytes);
assert.equal(openedH[0]!.data.length, hybridSrc.length);
const stats = encodeHybridWav(hybridSrc, 24).stats;
const duration = 8000 / 16000;
const kbps = (hybrid.files[0]!.packed * 8) / (duration * 1000);
assert.ok(kbps < 1411, `hybrid bitrate ${kbps}`);
assert.ok(stats.snr > 30, `hybrid SNR ${stats.snr}`);
assert.ok(stats.kbps > 0);

console.log(
  `resz v0.3 seats ok: text=${textPack.files[0]!.method} hybrid=${kbps.toFixed(1)} kbps snr=${stats.snr.toFixed(1)} dB`,
);
