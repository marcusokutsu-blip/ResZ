import assert from "node:assert/strict";
import { compressBytes, decompressBytes, fnv32 } from "../src/codec.ts";
import { seatToken, type ResidualTokenBytes } from "../src/kdropz.ts";

function check(name: string, data: Uint8Array) {
  for (const effort of ["flash", "tight"] as const) {
    const c = compressBytes(data, effort);
    const back = decompressBytes(c.packed, data.length, c.method);
    assert.equal(fnv32(back), fnv32(data), `${name} ${effort} ${c.methodName}`);
    assert.ok(c.reconstructible >= 0 && c.reconstructible <= 1);
    assert.ok(c.phiInt >= 0 && c.phiInt <= 1);
    assert.ok(c.packed.length <= data.length || data.length < 32);
  }
}

const patterns: { name: string; data: Uint8Array }[] = [];
for (const n of [0, 1, 2, 3, 7, 8, 15, 16, 31, 32, 63, 64, 127, 200]) {
  const d = new Uint8Array(n);
  for (let i = 0; i < n; i++) d[i] = (i * 17 + (i >> 3)) & 255;
  patterns.push({ name: `ramp-${n}`, data: d });
  const z = new Uint8Array(n);
  patterns.push({ name: `zero-${n}`, data: z });
}

const samples = 4000;
const pcm = new Uint8Array(samples * 2);
const view = new DataView(pcm.buffer);
for (let i = 0; i < samples; i++) {
  const s = Math.round(Math.sin(i / 17) * 9000 + Math.sin(i / 9) * 2000);
  view.setInt16(i * 2, s, true);
}
patterns.push({ name: "pcm-mono", data: pcm });

const stereo = new Uint8Array(samples * 4);
const sv = new DataView(stereo.buffer);
for (let i = 0; i < samples; i++) {
  sv.setInt16(i * 4, Math.round(Math.sin(i / 13) * 10000), true);
  sv.setInt16(i * 4 + 2, Math.round(Math.sin(i / 21) * 4000), true);
}
patterns.push({ name: "pcm-stereo", data: stereo });

const text = new TextEncoder().encode("residual seat holds the byte\n".repeat(80));
patterns.push({ name: "text", data: text });

const rnd = new Uint8Array(300);
for (let i = 0; i < rnd.length; i++) rnd[i] = (Math.imul(i + 1, 1103515245) >>> 16) & 255;
patterns.push({ name: "noise", data: rnd });

for (const pattern of patterns) check(pattern.name, pattern.data);

const tok: ResidualTokenBytes = {
  map: 1,
  residual: pcm.subarray(0, 64),
  booked: new Uint8Array([1, 2, 3, 4]),
};
const seated = seatToken(tok, "tight");
assert.ok(seated.reconstructible >= 0);
assert.ok(seated.ratio > 0);

console.log(`resz refine ok: ${patterns.length} patterns, token η=${seated.reconstructible.toFixed(3)}`);
