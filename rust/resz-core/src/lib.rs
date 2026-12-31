pub mod codec;
pub mod deflate;
pub mod hybrid;
pub mod lz;
pub mod old_seats;
pub mod pack;
pub mod rc;
pub mod seat_a;
pub mod seat_b;
pub mod seat_c;
pub mod seat_d;
pub mod tables;
pub mod wav;

pub use pack::{open_pack, open_release, pack_files, pack_release, PackEffort};

#[cfg(feature = "wasm")]
mod wasm;

#[cfg(target_arch = "wasm32")]
mod wasm_alloc;
