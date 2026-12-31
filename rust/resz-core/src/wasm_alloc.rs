//! C allocator shims so Chromium zlib can malloc inside the WASM module.

use std::alloc::{alloc, dealloc, Layout};
use std::alloc::realloc as sys_realloc;

#[no_mangle]
pub unsafe extern "C" fn malloc(size: usize) -> *mut u8 {
    if size == 0 {
        return std::ptr::null_mut();
    }
    let layout = Layout::from_size_align(size + 16, 16).unwrap();
    let ptr = alloc(layout);
    if ptr.is_null() {
        return ptr;
    }
    *(ptr as *mut usize) = size;
    ptr.add(16)
}

#[no_mangle]
pub unsafe extern "C" fn free(ptr: *mut u8) {
    if ptr.is_null() {
        return;
    }
    let base = ptr.sub(16);
    let size = *(base as *mut usize);
    let layout = Layout::from_size_align(size + 16, 16).unwrap();
    dealloc(base, layout);
}

#[no_mangle]
pub unsafe extern "C" fn realloc(ptr: *mut u8, size: usize) -> *mut u8 {
    if ptr.is_null() {
        return malloc(size);
    }
    if size == 0 {
        free(ptr);
        return std::ptr::null_mut();
    }
    let base = ptr.sub(16);
    let old = *(base as *mut usize);
    let layout = Layout::from_size_align(old + 16, 16).unwrap();
    let next = sys_realloc(base, layout, size + 16);
    if next.is_null() {
        return next;
    }
    *(next as *mut usize) = size;
    next.add(16)
}
