use std::env;
use std::fs;
use std::path::Path;
use resz_core::pack::{open_pack, pack_files, PackEffort};

fn usage() -> ! {
    eprintln!(
        "ResZ 0.3.1\n  resz pack [--flash|--tight|--hybrid] [-o out.resz] files...\n  resz open pack.resz [-d outdir]\n\n--hybrid is LOSSY. It is never selected by --flash or --tight.\nSNR and band NMR figures are objective proxies, not a listening test."
    );
    std::process::exit(1);
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        usage();
    }
    match args[0].as_str() {
        "pack" => {
            let mut effort = PackEffort::Flash;
            let mut out = String::new();
            let mut files = Vec::new();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--flash" => effort = PackEffort::Flash,
                    "--tight" => effort = PackEffort::Tight,
                    "--hybrid" => effort = PackEffort::Hybrid,
                    "-o" => {
                        i += 1;
                        out = args.get(i).cloned().unwrap_or_default();
                    }
                    s if s.starts_with('-') => usage(),
                    s => files.push(s.to_string()),
                }
                i += 1;
            }
            if files.is_empty() {
                usage();
            }
            if effort == PackEffort::Hybrid {
                eprintln!("LOSSY hybrid mode: restore is not bit-identical to the source WAV.");
            }
            let mut payload = Vec::new();
            for path in &files {
                let data = fs::read(path).unwrap_or_else(|e| {
                    eprintln!("{e}");
                    std::process::exit(1);
                });
                let name = Path::new(path).file_name().unwrap().to_string_lossy().into_owned();
                payload.push((name, data));
            }
            let bundle = pack_files(&payload, effort).unwrap_or_else(|e| {
                eprintln!("{e}");
                std::process::exit(1);
            });
            if out.is_empty() {
                let stem = Path::new(&files[0]).file_stem().unwrap().to_string_lossy();
                out = format!("{stem}.resz");
            }
            fs::write(&out, &bundle.bytes).unwrap();
            for row in &bundle.files {
                let tag = if row.lossy { " LOSSY" } else { "" };
                println!("{}  {} -> {}  {}{}  front={}", row.name, row.original, row.packed, row.method, tag, row.front);
            }
            println!("wrote {out} ({} bytes)", bundle.bytes.len());
        }
        "open" => {
            let mut dir = ".".to_string();
            let mut pack = String::new();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "-d" => {
                        i += 1;
                        dir = args.get(i).cloned().unwrap_or_else(|| ".".into());
                    }
                    s if s.starts_with('-') => usage(),
                    s => pack = s.to_string(),
                }
                i += 1;
            }
            if pack.is_empty() {
                usage();
            }
            fs::create_dir_all(&dir).unwrap();
            let bytes = fs::read(&pack).unwrap();
            let opened = open_pack(&bytes).unwrap_or_else(|e| {
                eprintln!("{e}");
                std::process::exit(1);
            });
            for file in opened {
                let dest = Path::new(&dir).join(&file.name);
                fs::write(&dest, &file.data).unwrap();
                println!("wrote {} ({} bytes)", dest.display(), file.data.len());
            }
        }
        _ => usage(),
    }
}
