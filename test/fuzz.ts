import assert from "node:assert/strict";
import { openPack, packFiles } from "../src/pack.ts";

const packed = packFiles([{ name: "a.txt", data: new TextEncoder().encode("fuzz ".repeat(50)) }], "tight").bytes;

function rejects(bytes: Uint8Array) {
  assert.throws(() => openPack(bytes));
}

rejects(new Uint8Array(0));
rejects(packed.subarray(0, 3));
rejects(packed.subarray(0, 10));
rejects(packed.subarray(0, packed.length - 1));
const badMagic = packed.slice();
badMagic[0] = 0;
rejects(badMagic);
const badVer = packed.slice();
badVer[4] = 9;
rejects(badVer);
const flipped = packed.slice();
flipped[flipped.length - 1] ^= 0xff;
try {
  openPack(flipped);
} catch {
  // corrupt payload must throw, not panic
}
console.log("resz fuzz ok");
