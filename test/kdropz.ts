import assert from "node:assert/strict";
import { compressToken, decompressToken, type ResidualTokenBytes } from "../src/kdropz.ts";

const tok: ResidualTokenBytes = {
  map: 2,
  residual: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
  booked: new Uint8Array([9, 10, 11]),
};

const packed = compressToken(tok, "tight");
const back = decompressToken(packed);
assert.equal(back.map, tok.map);
assert.deepEqual(Array.from(back.residual), Array.from(tok.residual));
assert.deepEqual(Array.from(back.booked), Array.from(tok.booked));
console.log("kdropz token roundtrip ok");
