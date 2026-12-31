use std::env;
use std::path::PathBuf;
use std::process::Command;

fn manifest_dir() -> PathBuf {
    PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap())
}

fn zlib_sources() -> Vec<&'static str> {
    vec![
        "adler32.c",
        "compress.c",
        "crc32.c",
        "deflate.c",
        "inflate.c",
        "inftrees.c",
        "trees.c",
        "uncompr.c",
        "zutil.c",
        "inffast.c",
        "infback.c",
        "cpu_features.c",
    ]
}

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let zlib = manifest.join("vendor/zlib");
    let target = env::var("TARGET").unwrap_or_default();
    println!("cargo:rerun-if-changed=vendor/zlib");
    println!("cargo:rerun-if-env-changed=WASI_SDK");

    if target.starts_with("wasm32") {
        build_wasm_zlib(&zlib);
    } else {
        let mut build = cc::Build::new();
        build.include(&zlib);
        build.define("HAVE_UNISTD_H", None);
        build.define("HAVE_STDARG_H", None);
        build.warnings(false);
        for src in zlib_sources() {
            build.file(zlib.join(src));
        }
        build.file(manifest.join("vendor/resz_z.c"));
        build.compile("zchrome");
    }
}

fn build_wasm_zlib(zlib: &PathBuf) {
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let sdk = env::var("WASI_SDK").unwrap_or_else(|_| {
        for cand in [
            "/tmp/wasi-sdk-24.0-x86_64-linux",
            "/opt/wasi-sdk",
            "/usr",
        ] {
            if PathBuf::from(cand).join("bin/clang").exists()
                || PathBuf::from(cand).join("bin/clang-18").exists()
            {
                return cand.to_string();
            }
        }
        panic!("WASM build needs WASI_SDK pointing at a wasi-sdk install");
    });
    let clang = {
        let a = PathBuf::from(&sdk).join("bin/clang");
        if a.exists() {
            a
        } else {
            PathBuf::from(&sdk).join("bin/clang-18")
        }
    };
    let sysroot = PathBuf::from(&sdk).join("share/wasi-sysroot");
    let mut objs = Vec::new();
    let mut sources: Vec<PathBuf> = zlib_sources().into_iter().map(|s| zlib.join(s)).collect();
    sources.push(manifest_dir().join("vendor/resz_z.c"));
    for src_path in sources {
        let src = src_path.file_name().unwrap().to_string_lossy().into_owned();
        let obj = out.join(format!("{src}.o"));
        let status = Command::new(&clang)
            .args([
                "--target=wasm32-unknown-unknown",
                "-O2",
                "-DHAVE_UNISTD_H",
                "-DHAVE_STDARG_H",
                "-I",
            ])
            .arg(zlib)
            .arg("-c")
            .arg(&src_path)
            .arg("-o")
            .arg(&obj)
            .status()
            .expect("clang");
        if !status.success() {
            let status = Command::new(&clang)
                .args(["--target=wasm32-wasip1", "--sysroot"])
                .arg(&sysroot)
                .args(["-O2", "-DHAVE_UNISTD_H", "-DHAVE_STDARG_H", "-I"])
                .arg(zlib)
                .arg("-c")
                .arg(&src_path)
                .arg("-o")
                .arg(&obj)
                .status()
                .expect("clang wasi");
            if !status.success() {
                panic!("failed to compile zlib {src} for wasm");
            }
        }
        objs.push(obj);
    }
    let lib = out.join("libzchrome.a");
    let ar = PathBuf::from(&sdk).join("bin/ar");
    let mut cmd = Command::new(if ar.exists() { ar } else { PathBuf::from("ar") });
    cmd.arg("rcs").arg(&lib);
    for obj in &objs {
        cmd.arg(obj);
    }
    assert!(cmd.status().unwrap().success(), "ar failed");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=zchrome");
}
