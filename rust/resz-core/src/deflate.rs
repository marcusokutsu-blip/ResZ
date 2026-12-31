//! Raw deflate/inflate via Chromium zlib 1.4, matching Node `deflateRawSync`.

use std::os::raw::{c_int, c_ulong};

extern "C" {
    fn resz_deflate_raw(
        input: *const u8,
        n: c_ulong,
        level: c_int,
        out: *mut *mut u8,
        out_n: *mut c_ulong,
    ) -> c_int;
    fn resz_inflate_raw(
        input: *const u8,
        n: c_ulong,
        out: *mut *mut u8,
        out_n: *mut c_ulong,
    ) -> c_int;
    fn resz_free(p: *mut u8);
}

pub fn deflate_raw(src: &[u8], level: i32) -> Result<Vec<u8>, String> {
    unsafe {
        let mut out: *mut u8 = std::ptr::null_mut();
        let mut out_n: c_ulong = 0;
        let rc = resz_deflate_raw(src.as_ptr(), src.len() as c_ulong, level, &mut out, &mut out_n);
        if rc != 0 || out.is_null() {
            return Err("deflate failed".into());
        }
        let slice = std::slice::from_raw_parts(out, out_n as usize);
        let v = slice.to_vec();
        resz_free(out);
        Ok(v)
    }
}

pub fn inflate_raw(src: &[u8]) -> Result<Vec<u8>, String> {
    unsafe {
        let mut out: *mut u8 = std::ptr::null_mut();
        let mut out_n: c_ulong = 0;
        let rc = resz_inflate_raw(src.as_ptr(), src.len() as c_ulong, &mut out, &mut out_n);
        if rc != 0 || out.is_null() {
            return Err("ResZ inflate failed.".into());
        }
        let slice = std::slice::from_raw_parts(out, out_n as usize);
        let v = slice.to_vec();
        resz_free(out);
        Ok(v)
    }
}
