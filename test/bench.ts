/**
 * Residual sim bench. Exact restore is required. Ratios are host measurement.
 * Φ_floor = 0.012. reconstructible is the fraction of residual bytes inside it.
 */
import assert from "node:assert/strict";
import { compressBytes, decompressBytes, fnv32 } from "../src/codec.ts";
import { formatForward } from "../src/format.ts";
import { openPack, packFiles } from "../src/pack.ts";

function wav(samples: number, fill: (i: number, ch: number) => number, channels = 1): Uint8Array {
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

const rate = 16000;
const rows: { name: string; data: Uint8Array }[] = [
  {
    name: "sine-mono",
    data: wav(rate, (i) => Math.sin((2 * Math.PI * 220 * i) / rate) * 8000),
  },
  {
    name: "chord-env",
    data: wav(rate, (i) => {
      const env = 0.25 + 0.75 * Math.abs(Math.sin((2 * Math.PI * i) / rate));
      return (
        env *
        (Math.sin((2 * Math.PI * 220 * i) / rate) * 11000 +
          Math.sin((2 * Math.PI * 277.18 * i) / rate) * 5000 +
          Math.sin((2 * Math.PI * 329.63 * i) / rate) * 3500)
      );
    }),
  },
  {
    name: "chord-stereo",
    data: wav(
      rate,
      (i, ch) => {
        const env = 0.3 + 0.7 * (0.5 + 0.5 * Math.sin((2 * Math.PI * i) / (rate * 0.7)));
        const f = ch === 0 ? 220 : 330;
        return env * Math.sin((2 * Math.PI * f * i) / rate) * 10000;
      },
      2,
    ),
  },
  {
    name: "json",
    data: new TextEncoder().encode(
      Array.from({ length: 400 }, (_, i) => `{"id":${i % 20},"note":"residual","v":${i % 7}}`).join("\n"),
    ),
  },
  {
    name: "stereo-same",
    data: wav(
      rate,
      (i) => Math.sin((2 * Math.PI * 220 * i) / rate) * 8000,
      2,
    ),
  },
  {
    name: "beat",
    data: wav(rate, (i) => {
      const t = i / rate;
      return (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 442 * t)) * 4000;
    }),
  },
  {
    name: "mix",
    data: wav(rate, (i) => {
      const t = i / rate;
      const n = ((Math.imul(i + 1, 1664525) + 1013904223) >>> 0) / 4294967296 - 0.5;
      return (
        Math.sin(2 * Math.PI * 55 * t) * 5000 +
        (Math.sin(2 * Math.PI * 220 * t) + Math.sin(2 * Math.PI * 277 * t) + Math.sin(2 * Math.PI * 330 * t)) * 1500 +
        n * 2500
      );
    }),
  },
];

console.log("name          effort  front     method     bytes    packed   %left  ratio");
const tightPacked = new Map<string, number>();
for (const row of rows) {
  const payload = formatForward(row.data).payload;
  for (const effort of ["flash", "tight"] as const) {
    const bundle = packFiles([{ name: `${row.name}.bin`, data: row.data }], effort);
    const opened = openPack(bundle.bytes);
    assert.equal(fnv32(opened[0]!.data), fnv32(row.data));
    const raw = compressBytes(payload, effort);
    const back = decompressBytes(raw.packed, payload.length, raw.method);
    assert.equal(fnv32(back), fnv32(payload));
    if (effort === "flash") tightPacked.set(row.name, bundle.packed);
    else assert.ok(bundle.packed <= tightPacked.get(row.name)!, `${row.name} tight grew`);
    const ratio = (row.data.length / bundle.packed).toFixed(2).padStart(6);
    const left = `${Math.round((100 * bundle.packed) / row.data.length)}%`.padStart(5);
    const method = bundle.files[0]!.method;
    const front = bundle.files[0]!.front;
    console.log(
      `${row.name.padEnd(13)} ${effort.padEnd(6)} ${front.padEnd(9)} ${method.padEnd(10)} ${String(row.data.length).padStart(7)} ${String(bundle.packed).padStart(8)} ${left} ${ratio}`,
    );
  }
}
console.log("resz bench ok");
