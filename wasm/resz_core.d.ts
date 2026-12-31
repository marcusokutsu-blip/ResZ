/* tslint:disable */
/* eslint-disable */
export function pack_bundle(names: Array<any>, datas: Array<any>, effort: string): Uint8Array;
export function open_bundle(bytes: Uint8Array): Array<any>;
export function pack_one(name: string, data: Uint8Array, effort: string): Uint8Array;
export function open_one(bytes: Uint8Array): Uint8Array;
export function pack_release_bytes(name: string, data: Uint8Array, effort: string, file_cap: number, pack_cap: number, pack_bytes: number): Array<any>;
export function open_release_bytes(packs: Array<any>): Uint8Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly malloc: (a: number) => number;
  readonly free: (a: number) => void;
  readonly realloc: (a: number, b: number) => number;
  readonly pack_bundle: (a: any, b: any, c: number, d: number) => [number, number, number, number];
  readonly open_bundle: (a: number, b: number) => [number, number, number];
  readonly pack_one: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
  readonly open_one: (a: number, b: number) => [number, number, number, number];
  readonly pack_release_bytes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number];
  readonly open_release_bytes: (a: any) => [number, number, number, number];
  readonly __wbindgen_export_0: WebAssembly.Table;
  readonly __wbindgen_malloc: (a: number, b: number) => number;
  readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
  readonly __externref_table_dealloc: (a: number) => void;
  readonly __wbindgen_free: (a: number, b: number, c: number) => void;
  readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;
/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
*
* @returns {InitOutput}
*/
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
