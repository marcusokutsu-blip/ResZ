/**
 * Optional WASM backend. The pure TypeScript codec stays available when
 * the module cannot be loaded.
 */

type WasmMod = {
  pack_bundle: (names: string[], datas: Uint8Array[], effort: string) => Uint8Array;
  open_bundle: (bytes: Uint8Array) => [string, Uint8Array][];
  pack_release_bytes: (
    name: string,
    data: Uint8Array,
    effort: string,
    fileCap: number,
    packCap: number,
    packBytes: number,
  ) => Uint8Array[];
  open_release_bytes: (packs: Uint8Array[]) => Uint8Array;
};

let cached: WasmMod | null | undefined;

export async function loadWasm(): Promise<WasmMod | null> {
  if (cached !== undefined) return cached;
  if (typeof process !== "undefined" && process.env?.RESZ_FORCE_TS === "1") {
    cached = null;
    return null;
  }
  try {
    const mod = await import("../wasm/resz.js");
    const wasmUrl = new URL("../wasm/resz.wasm", import.meta.url);
    let bytes: BufferSource;
    if (typeof process !== "undefined" && process.versions?.node) {
      const { readFileSync } = await import("node:fs");
      const { fileURLToPath } = await import("node:url");
      bytes = readFileSync(fileURLToPath(wasmUrl));
    } else {
      bytes = await fetch(wasmUrl).then((r) => r.arrayBuffer());
    }
    if (typeof mod.initSync === "function") mod.initSync({ module: bytes });
    else await mod.default({ module_or_path: bytes });
    cached = mod as unknown as WasmMod;
    return cached;
  } catch {
    cached = null;
    return null;
  }
}

export function wasmSync(): WasmMod | null {
  return cached ?? null;
}

/** Start loading WASM. Safe to call more than once. */
export const wasmReady = loadWasm();
