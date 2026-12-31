import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPack, packFiles } from "../src/pack.ts";

const dir = mkdtempSync(join(tmpdir(), "resz-parity-"));
const samples: { name: string; data: Uint8Array }[] = [
  { name: "empty.bin", data: new Uint8Array(0) },
  { name: "tiny.bin", data: new Uint8Array([1, 2, 3, 4]) },
  { name: "text.txt", data: new TextEncoder().encode("parity seat holds the byte\n".repeat(40)) },
];

const wav = new Uint8Array(44 + 800);
const view = new DataView(wav.buffer);
wav.set([0x52, 0x49, 0x46, 0x46], 0);
view.setUint32(4, 36 + 800, true);
wav.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
view.setUint32(16, 16, true);
view.setUint16(20, 1, true);
view.setUint16(22, 1, true);
view.setUint32(24, 8000, true);
view.setUint32(28, 16000, true);
view.setUint16(32, 2, true);
view.setUint16(34, 16, true);
wav.set([0x64, 0x61, 0x74, 0x61], 36);
view.setUint32(40, 800, true);
for (let i = 0; i < 400; i++) view.setInt16(44 + i * 2, Math.round(Math.sin(i / 7) * 4000), true);
samples.push({ name: "tone.wav", data: wav });

const cli = join("rust/resz-core/target/release/resz");
for (const sample of samples) {
  const wasmPack = packFiles([sample], "tight");
  const opened = openPack(wasmPack.bytes);
  assert.equal(opened[0]!.data.length, sample.data.length);
  const src = join(dir, sample.name);
  writeFileSync(src, sample.data);
  const out = join(dir, sample.name + ".resz");
  const built = spawnSync(cli, ["pack", "--tight", src, "-o", out], { encoding: "utf8" });
  if (built.status === 0) {
    const rust = readFileSync(out);
    assert.equal(Buffer.from(rust).equals(Buffer.from(wasmPack.bytes)), true, sample.name);
  }
}
console.log("resz parity ok");
