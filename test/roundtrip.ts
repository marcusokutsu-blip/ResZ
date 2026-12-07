import assert from "node:assert/strict";
import { fnv32 } from "../src/codec.ts";
import { openPack, packFiles } from "../src/pack.ts";

function wavPcm(): Uint8Array {
  const samples = 4000;
  const data = new Uint8Array(44 + samples * 2);
  const view = new DataView(data.buffer);
  data.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + samples * 2, true);
  data.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  data.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    const s = i < 800 ? 0 : Math.round(Math.sin(i / 12) * 8000);
    view.setInt16(44 + i * 2, s, true);
  }
  return data;
}

function mp3Frames(): Uint8Array {
  const frame = new Uint8Array(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  for (let i = 4; i < frame.length; i++) frame[i] = (i * 17 + (i % 13)) & 255;
  const out = new Uint8Array(frame.length * 3);
  out.set(frame, 0);
  out.set(frame, frame.length);
  out.set(frame, frame.length * 2);
  return out;
}

function mp4(): Uint8Array {
  const samples = new Uint8Array(4000);
  for (let i = 0; i < samples.length; i++) samples[i] = (i * 3 + (i % 64)) & 255;
  const ftypBody = new TextEncoder().encode("isom\0\0\0\0isomiso2mp41");
  const out = new Uint8Array(8 + ftypBody.length + 8 + samples.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 8 + ftypBody.length);
  out.set([0x66, 0x74, 0x79, 0x70], 4);
  out.set(ftypBody, 8);
  const mdat = 8 + ftypBody.length;
  view.setUint32(mdat, 8 + samples.length);
  out.set([0x6d, 0x64, 0x61, 0x74], mdat + 4);
  out.set(samples, mdat + 8);
  return out;
}

const files = [
  { name: "tone.wav", data: wavPcm() },
  { name: "clip.mp3", data: mp3Frames() },
  { name: "clip.mp4", data: mp4() },
  { name: "notes.txt", data: new TextEncoder().encode("beside the media\n") },
];

for (const effort of ["flash", "tight"] as const) {
  const bundle = packFiles(files, effort);
  const opened = openPack(bundle.bytes);
  assert.equal(opened.length, files.length);
  files.forEach((file, i) => {
    assert.equal(opened[i]!.name, file.name);
    assert.equal(fnv32(opened[i]!.data), fnv32(file.data));
  });
}

console.log("resz roundtrip ok: wav mp3 mp4 txt");
