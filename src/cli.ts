/**
 * ResZ command line. Hybrid mode is LOSSY and opt-in only.
 *
 *   node --experimental-strip-types src/cli.ts pack [--flash|--tight|--hybrid] [-o out.resz] files...
 *   node --experimental-strip-types src/cli.ts open pack.resz [-d outdir]
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { openPack, packFiles, type PackEffort } from "./pack.ts";

function usage(): never {
  console.error(`ResZ 0.3.0
  pack [--flash|--tight|--hybrid] [-o out.resz] files...
  open pack.resz [-d outdir]

--hybrid is LOSSY. It is never selected by --flash or --tight.
SNR and band NMR figures are objective proxies, not a listening test.`);
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.length === 0) usage();
const cmd = args[0];

if (cmd === "pack") {
  let effort: PackEffort = "flash";
  let outPath = "";
  const files: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--flash") effort = "flash";
    else if (a === "--tight") effort = "tight";
    else if (a === "--hybrid") effort = "hybrid";
    else if (a === "-o") outPath = args[++i] ?? "";
    else if (a.startsWith("-")) usage();
    else files.push(a);
  }
  if (files.length === 0) usage();
  if (effort === "hybrid") {
    console.error("LOSSY hybrid mode: restore is not bit-identical to the source WAV.");
  }
  const payload = files.map((path) => ({ name: basename(path), data: new Uint8Array(readFileSync(path)) }));
  const bundle = packFiles(payload, effort);
  const dest = outPath || `${basename(files[0]!).replace(/\.[^.]+$/, "")}.resz`;
  writeFileSync(dest, bundle.bytes);
  for (const row of bundle.files) {
    const tag = row.lossy ? " LOSSY" : "";
    console.log(`${row.name}  ${row.original} -> ${row.packed}  ${row.method}${tag}  front=${row.front}`);
  }
  console.log(`wrote ${dest} (${bundle.packed} bytes)`);
} else if (cmd === "open") {
  let dir = ".";
  let packPath = "";
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-d") dir = args[++i] ?? ".";
    else if (a.startsWith("-")) usage();
    else packPath = a;
  }
  if (!packPath) usage();
  mkdirSync(dir, { recursive: true });
  const opened = openPack(new Uint8Array(readFileSync(packPath)));
  for (const file of opened) {
    const dest = join(dir, file.name);
    writeFileSync(dest, file.data);
    console.log(`wrote ${dest} (${file.data.length} bytes)`);
  }
} else {
  usage();
}
