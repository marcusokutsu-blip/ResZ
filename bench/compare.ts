/**
 * Reproducible ResZ 0.3 comparison.
 *
 * Locates or builds the corpus from bench/manifest.json, then packs each
 * file with ResZ tight and, when installed, FLAC, WavPack, xz, zstd, bzip2,
 * optipng, and cjxl.
 *
 *   RESZ_CORPUS=/path/to/corpus npm run bench
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openPack, packFiles } from "../src/pack.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = JSON.parse(readFileSync(join(ROOT, "bench/manifest.json"), "utf8")) as {
  audio: Entry[];
  images: Entry[];
  text: Entry[];
};

type Entry = {
  name: string;
  sha256: string;
  bytes: number;
  license: string;
  source: string;
  prepare?: string;
};

type Row = {
  name: string;
  original: number;
  resz: number;
  method: string;
  encMs: number;
  decMs: number;
  others: Record<string, number | null>;
};

function sha256(data: Uint8Array | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function which(cmd: string): boolean {
  const r = spawnSync("which", [cmd], { encoding: "utf8" });
  return r.status === 0;
}

function corpusRoots(): string[] {
  const roots = [];
  if (process.env.RESZ_CORPUS) roots.push(process.env.RESZ_CORPUS);
  roots.push(join(ROOT, "bench/corpus"));
  roots.push("/cursor/stores/bot/resz-sandbox/corpus");
  return roots;
}

function findExisting(rel: string): string | null {
  for (const root of corpusRoots()) {
    const candidates = [
      join(root, rel),
      join(root, "audio", rel),
      join(root, "images", rel),
      join(root, "text", rel),
      join(root, "canterbury-repo/canterbury", rel),
    ];
    for (const path of candidates) {
      if (existsSync(path) && statSync(path).isFile()) return path;
    }
  }
  return null;
}

function download(url: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  const r = spawnSync("curl", ["-fsSL", "--retry", "3", "-o", dest, url], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`download failed: ${url}\n${r.stderr}`);
}

function ensureFile(entry: Entry, kind: "audio" | "images" | "text"): string {
  const destDir = join(ROOT, "bench/corpus", kind);
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, entry.name);
  if (existsSync(dest) && sha256(readFileSync(dest)) === entry.sha256) return dest;

  const existing = findExisting(entry.name);
  if (existing && sha256(readFileSync(existing)) === entry.sha256) {
    copyFileSync(existing, dest);
    return dest;
  }

  if (entry.source === "generated") {
    if (entry.name.endsWith(".wav")) generateSynth(destDir);
    else {
      const r = spawnSync("python3", [join(ROOT, "bench/gen_text.py"), destDir], { encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
    }
  } else if (kind === "text") {
    download(entry.source, dest);
  } else if (kind === "images") {
    const png = dest.replace(/\.ppm$|\.pgm$/, ".png");
    download(entry.source, png);
    const py = `
from PIL import Image
im = Image.open(${JSON.stringify(png)})
w, h = im.size
if ${JSON.stringify(entry.name)}.endswith(".pgm"):
    raw = im.convert("L").tobytes()
    open(${JSON.stringify(dest)}, "wb").write(f"P5\\n{w} {h}\\n255\\n".encode() + raw)
else:
    raw = im.convert("RGB").tobytes()
    open(${JSON.stringify(dest)}, "wb").write(f"P6\\n{w} {h}\\n255\\n".encode() + raw)
`;
    const r = spawnSync("python3", ["-c", py], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
  } else if (kind === "audio") {
    const flac = dest.replace(/\.wav$/, ".flac");
    download(entry.source, flac);
    const channels = entry.name === "solo_gavotte.wav" ? "1" : "2";
    const r = spawnSync(
      "ffmpeg",
      ["-y", "-i", flac, "-t", "20", "-ac", channels, "-ar", "44100", "-sample_fmt", "s16", dest],
      { encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(r.stderr);
  }

  if (!existsSync(dest)) throw new Error(`missing corpus file ${entry.name}`);
  const got = sha256(readFileSync(dest));
  if (got !== entry.sha256) {
    throw new Error(`${entry.name} SHA-256 mismatch: got ${got}, expected ${entry.sha256}`);
  }
  return dest;
}

function wavBytes(samples: number, channels: number, fill: (i: number, ch: number) => number): Uint8Array {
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

function generateSynth(dir: string): void {
  const rate = 16000;
  writeFileSync(join(dir, "synth_sine_mono.wav"), wavBytes(rate, 1, (i) => Math.sin((2 * Math.PI * 220 * i) / rate) * 8000));
  writeFileSync(
    join(dir, "synth_chord_stereo.wav"),
    wavBytes(rate, 2, (i, ch) => {
      const env = 0.3 + 0.7 * (0.5 + 0.5 * Math.sin((2 * Math.PI * i) / (rate * 0.7)));
      const f = ch === 0 ? 220 : 330;
      return env * Math.sin((2 * Math.PI * f * i) / rate) * 10000;
    }),
  );
  writeFileSync(
    join(dir, "synth_mix.wav"),
    wavBytes(rate, 1, (i) => {
      const t = i / rate;
      const n = ((Math.imul(i + 1, 1664525) + 1013904223) >>> 0) / 4294967296 - 0.5;
      return (
        Math.sin(2 * Math.PI * 55 * t) * 5000 +
        (Math.sin(2 * Math.PI * 220 * t) + Math.sin(2 * Math.PI * 277 * t) + Math.sin(2 * Math.PI * 330 * t)) * 1500 +
        n * 2500
      );
    }),
  );
}

function fileSize(path: string): number {
  return statSync(path).size;
}

function compressOther(kind: string, src: string, tmp: string): number | null {
  try {
    if (kind === "xz" && which("xz")) {
      const out = join(tmp, "f.xz");
      const r = spawnSync("xz", ["-9e", "-c", src], { maxBuffer: 64 * 1024 * 1024 });
      if (r.status !== 0) return null;
      writeFileSync(out, r.stdout);
      return fileSize(out);
    }
    if (kind === "zstd" && which("zstd")) {
      const out = join(tmp, "f.zst");
      const r = spawnSync("zstd", ["-19", "--long", "-q", "-f", src, "-o", out]);
      return r.status === 0 ? fileSize(out) : null;
    }
    if (kind === "bzip2" && which("bzip2")) {
      const r = spawnSync("bzip2", ["-9", "-c", src], { maxBuffer: 64 * 1024 * 1024 });
      if (r.status !== 0) return null;
      writeFileSync(join(tmp, "f.bz2"), r.stdout);
      return r.stdout.length;
    }
    if (kind === "flac8" && which("flac")) {
      const out = join(tmp, "f.flac");
      const r = spawnSync("flac", ["-8", "-s", "-f", src, "-o", out]);
      return r.status === 0 ? fileSize(out) : null;
    }
    if (kind === "flac8ep" && which("flac")) {
      const out = join(tmp, "f8ep.flac");
      const r = spawnSync("flac", ["-8", "-e", "-p", "-s", "-f", src, "-o", out]);
      return r.status === 0 ? fileSize(out) : null;
    }
    if (kind === "wavpack" && which("wavpack")) {
      const out = join(tmp, "f.wv");
      const r = spawnSync("wavpack", ["-hhx3", "-q", "-y", src, "-o", out]);
      return r.status === 0 ? fileSize(out) : null;
    }
    if ((kind === "optipng" || kind === "cjxl") && (which("optipng") || which("cjxl"))) {
      const png = join(tmp, "img.png");
      const py = `from PIL import Image; Image.open(${JSON.stringify(src)}).save(${JSON.stringify(png)})`;
      const conv = spawnSync("python3", ["-c", py], { encoding: "utf8" });
      if (conv.status !== 0) return null;
      if (kind === "optipng" && which("optipng")) {
        const r = spawnSync("optipng", ["-o7", "-quiet", png]);
        return r.status === 0 ? fileSize(png) : null;
      }
      if (kind === "cjxl" && which("cjxl")) {
        const jxl = join(tmp, "img.jxl");
        const r = spawnSync("cjxl", [png, jxl, "-d", "0", "-e", "9", "--quiet"]);
        return r.status === 0 ? fileSize(jxl) : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function pct(n: number, orig: number): string {
  return `${((100 * n) / orig).toFixed(2)}%`;
}

function printTable(title: string, rows: Row[], cols: string[]): void {
  console.log(`\n## ${title}`);
  console.log(["File", "Original", "ResZ 0.3 tight", ...cols].join(" | "));
  for (const row of rows) {
    const cells = [
      row.name,
      String(row.original),
      `${row.resz} (${pct(row.resz, row.original)})`,
      ...cols.map((c) => {
        const v = row.others[c];
        return v == null ? "—" : `${v} (${pct(v, row.original)})`;
      }),
    ];
    console.log(cells.join(" | "));
  }
  console.log("\nEncode/decode ms (ResZ):");
  for (const row of rows) {
    console.log(`  ${row.name}: ${row.encMs.toFixed(0)} / ${row.decMs.toFixed(0)}  seat=${row.method}`);
  }
}

function benchGroup(kind: "audio" | "images" | "text", entries: Entry[], cols: string[]): Row[] {
  const tmp = join(ROOT, "bench/out");
  mkdirSync(tmp, { recursive: true });
  const rows: Row[] = [];
  for (const entry of entries) {
    const path = ensureFile(entry, kind);
    const data = new Uint8Array(readFileSync(path));
    process.stderr.write(`[${kind}] ${entry.name} (${data.length} B)\n`);
    const t0 = performance.now();
    const bundle = packFiles([{ name: entry.name, data }], "tight");
    const encMs = performance.now() - t0;
    const t1 = performance.now();
    const opened = openPack(bundle.bytes);
    const decMs = performance.now() - t1;
    if (sha256(opened[0]!.data) !== entry.sha256) throw new Error(`${entry.name} restore mismatch`);
    const others: Record<string, number | null> = {};
    for (const col of cols) others[col] = compressOther(col, path, tmp);
    rows.push({
      name: entry.name,
      original: data.length,
      resz: bundle.bytes.length,
      method: bundle.files[0]!.method,
      encMs,
      decMs,
      others,
    });
  }
  return rows;
}

const audioCols = ["flac8", "flac8ep", "wavpack", "xz", "zstd", "bzip2"];
const imageCols = ["optipng", "cjxl", "xz", "zstd", "bzip2"];
const textCols = ["xz", "zstd", "bzip2"];

const audio = benchGroup("audio", MANIFEST.audio, audioCols);
const images = benchGroup("images", MANIFEST.images, imageCols);
const text = benchGroup("text", MANIFEST.text, textCols);

printTable("Audio", audio, audioCols);
printTable("Images", images, imageCols);
printTable("Text and data", text, textCols);

mkdirSync(join(ROOT, "bench/out"), { recursive: true });
writeFileSync(join(ROOT, "bench/out/results.json"), JSON.stringify({ audio, images, text }, null, 2));
console.log("\nWrote bench/out/results.json");
