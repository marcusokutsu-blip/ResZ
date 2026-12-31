use crate::pack::{open_pack, open_release, pack_files, pack_release, PackEffort};
use wasm_bindgen::prelude::*;

fn effort_of(s: &str) -> Result<PackEffort, JsValue> {
    match s {
        "flash" => Ok(PackEffort::Flash),
        "tight" => Ok(PackEffort::Tight),
        "hybrid" => Ok(PackEffort::Hybrid),
        _ => Err(JsValue::from_str("Unknown ResZ effort.")),
    }
}

fn files_from_js(names: &js_sys::Array, datas: &js_sys::Array) -> Result<Vec<(String, Vec<u8>)>, JsValue> {
    if names.length() != datas.length() {
        return Err(JsValue::from_str("Name and data counts differ."));
    }
    let mut files = Vec::new();
    for i in 0..names.length() {
        let name = names.get(i).as_string().unwrap_or_else(|| "file".into());
        let data = js_sys::Uint8Array::new(&datas.get(i)).to_vec();
        files.push((name, data));
    }
    Ok(files)
}

#[wasm_bindgen]
pub fn pack_bundle(names: js_sys::Array, datas: js_sys::Array, effort: &str) -> Result<Vec<u8>, JsValue> {
    let files = files_from_js(&names, &datas)?;
    let bundle = pack_files(&files, effort_of(effort)?).map_err(|e| JsValue::from_str(&e))?;
    Ok(bundle.bytes)
}

#[wasm_bindgen]
pub fn open_bundle(bytes: &[u8]) -> Result<js_sys::Array, JsValue> {
    let files = open_pack(bytes).map_err(|e| JsValue::from_str(&e))?;
    let out = js_sys::Array::new();
    for file in files {
        let row = js_sys::Array::new();
        row.push(&JsValue::from_str(&file.name));
        row.push(&js_sys::Uint8Array::from(file.data.as_slice()));
        out.push(&row);
    }
    Ok(out)
}

#[wasm_bindgen]
pub fn pack_one(name: &str, data: &[u8], effort: &str) -> Result<Vec<u8>, JsValue> {
    let bundle = pack_files(&[(name.to_string(), data.to_vec())], effort_of(effort)?)
        .map_err(|e| JsValue::from_str(&e))?;
    Ok(bundle.bytes)
}

#[wasm_bindgen]
pub fn open_one(bytes: &[u8]) -> Result<Vec<u8>, JsValue> {
    let files = open_pack(bytes).map_err(|e| JsValue::from_str(&e))?;
    files
        .into_iter()
        .next()
        .map(|f| f.data)
        .ok_or_else(|| JsValue::from_str("ResZ pack is empty."))
}

#[wasm_bindgen]
pub fn pack_release_bytes(name: &str, data: &[u8], effort: &str, file_cap: u32, pack_cap: u32, pack_bytes: u32) -> Result<js_sys::Array, JsValue> {
    let release = pack_release(
        name,
        data,
        effort_of(effort)?,
        file_cap as usize,
        pack_cap as usize,
        pack_bytes as usize,
    )
    .map_err(|e| JsValue::from_str(&e))?;
    let arr = js_sys::Array::new();
    for pack in release.packs {
        arr.push(&js_sys::Uint8Array::from(pack.bytes.as_slice()));
    }
    Ok(arr)
}

#[wasm_bindgen]
pub fn open_release_bytes(packs: js_sys::Array) -> Result<Vec<u8>, JsValue> {
    let mut owned = Vec::new();
    for i in 0..packs.length() {
        owned.push(js_sys::Uint8Array::new(&packs.get(i)).to_vec());
    }
    open_release(&owned).map_err(|e| JsValue::from_str(&e))
}
