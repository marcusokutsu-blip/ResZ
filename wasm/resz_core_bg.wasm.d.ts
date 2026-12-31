/* tslint:disable */
/* eslint-disable */
export const memory: WebAssembly.Memory;
export const malloc: (a: number) => number;
export const free: (a: number) => void;
export const realloc: (a: number, b: number) => number;
export const pack_bundle: (a: any, b: any, c: number, d: number) => [number, number, number, number];
export const open_bundle: (a: number, b: number) => [number, number, number];
export const pack_one: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
export const open_one: (a: number, b: number) => [number, number, number, number];
export const pack_release_bytes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number];
export const open_release_bytes: (a: any) => [number, number, number, number];
export const __wbindgen_export_0: WebAssembly.Table;
export const __wbindgen_malloc: (a: number, b: number) => number;
export const __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
export const __externref_table_dealloc: (a: number) => void;
export const __wbindgen_free: (a: number, b: number, c: number) => void;
export const __wbindgen_start: () => void;
