import assert from "node:assert/strict";
import { fnv32 } from "../src/codec.ts";
import { MAX_FILE_BYTES, MAX_PACK_BYTES, openPack, packFiles } from "../src/pack.ts";

assert.equal(MAX_FILE_BYTES, 0x4000_0000);
assert.equal(MAX_PACK_BYTES, MAX_FILE_BYTES);

const unit = new TextEncoder().encode("residual seat holds the byte\n");
const blocks = Math.ceil(9_000_000 / unit.length);
const data = new Uint8Array(blocks * unit.length);
for (let offset = 0; offset < data.length; offset += unit.length) data.set(unit, offset);
assert.ok(data.length > 8_000_000);
assert.ok(data.length <= MAX_FILE_BYTES);

for (const effort of ["flash", "tight"] as const) {
  const bundle = packFiles([{ name: "book.txt", data }], effort);
  assert.ok(bundle.packed < bundle.original);
  const opened = openPack(bundle.bytes);
  assert.equal(opened.length, 1);
  assert.equal(opened[0]!.name, "book.txt");
  assert.equal(opened[0]!.data.length, data.length);
  assert.equal(fnv32(opened[0]!.data), fnv32(data));
}

console.log(`resz large ok: ${data.length} bytes, cap ${MAX_FILE_BYTES}`);
