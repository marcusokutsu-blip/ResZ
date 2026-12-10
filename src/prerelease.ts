import { fnv32, type Effort } from "./codec.ts";
import { MAX_FILE_BYTES, MAX_FILES, openPack, packFiles } from "./pack.ts";

export type ReleasePack = {
  name: string;
  bytes: Uint8Array;
};

export type Release = {
  source: string;
  bytes: number;
  fnv: number;
  packs: ReleasePack[];
  packed: number;
};

export function manifestText(release: Release): string {
  const lines = [
    "RESZ-RELEASE 1",
    `source ${release.source}`,
    `bytes ${release.bytes}`,
    `fnv ${release.fnv}`,
    `packs ${release.packs.length}`,
    ...release.packs.map((pack) => `pack ${pack.name}`),
    "",
  ];
  return lines.join("\n");
}

export function packRelease(
  sourceName: string,
  data: Uint8Array,
  effort: Effort = "tight",
  fileCap = MAX_FILE_BYTES,
  packCap = MAX_FILES,
): Release {
  if (fileCap < 1 || packCap < 1) throw new Error("ResZ release caps must be positive.");
  const slices: { name: string; data: Uint8Array }[] = [];
  const stem = sourceName.split(/[/\\]/).pop() || "file";
  for (let offset = 0, index = 0; offset < data.length; offset += fileCap, index += 1) {
    const end = Math.min(offset + fileCap, data.length);
    slices.push({
      name: `${stem}.${String(index).padStart(5, "0")}`,
      data: data.subarray(offset, end),
    });
  }
  if (slices.length === 0) slices.push({ name: `${stem}.00000`, data: new Uint8Array() });
  const packs: ReleasePack[] = [];
  let packed = 0;
  for (let start = 0, packIndex = 0; start < slices.length; start += packCap, packIndex += 1) {
    const bundle = packFiles(slices.slice(start, start + packCap), effort);
    const name = `${stem}.${String(packIndex).padStart(3, "0")}.resz`;
    packs.push({ name, bytes: bundle.bytes });
    packed += bundle.bytes.length;
  }
  return {
    source: stem,
    bytes: data.length,
    fnv: fnv32(data),
    packs,
    packed,
  };
}

export function openRelease(packs: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const pack of packs) {
    for (const file of openPack(pack)) {
      parts.push(file.data);
      total += file.data.length;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
