import assert from "node:assert/strict";
import { fnv32 } from "../src/codec.ts";
import { openRelease, packRelease } from "../src/prerelease.ts";

const line = new TextEncoder().encode("light\tbond|gravity\tphysics\tlight holds the bond\n");
const data = new Uint8Array(line.length * 400);
for (let offset = 0; offset < data.length; offset += line.length) data.set(line, offset);

const release = packRelease("pages.tsv", data, "tight", 800, 3);
assert.ok(release.packs.length > 1);
assert.ok(release.packed < release.bytes);
const opened = openRelease(release.packs.map((pack) => pack.bytes));
assert.equal(opened.length, data.length);
assert.equal(fnv32(opened), release.fnv);

const budget = packRelease("pages.tsv", data, "tight", 800, 24, 2000);
assert.ok(budget.packs.length > 1);
assert.equal(fnv32(openRelease(budget.packs.map((pack) => pack.bytes))), fnv32(data));

console.log(
  `resz prerelease ok: ${release.bytes} -> ${release.packed} in ${release.packs.length} packs`,
);
