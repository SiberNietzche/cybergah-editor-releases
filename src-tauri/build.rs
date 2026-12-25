use std::fmt::Write;
use std::path::Path;

fn main() {
    embed_stickers();
    tauri_build::build()
}

/// On Android, bundled resources live inside the APK where FFmpeg cannot read
/// them, so the sticker packs are compiled into the library instead and written
/// out to the app's data folder at runtime. Desktop builds embed nothing.
fn embed_stickers() {
    let out = Path::new(&std::env::var("OUT_DIR").unwrap()).join("stickers.rs");
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("stickers");
    println!("cargo:rerun-if-changed=stickers");
    let mut code = String::from("pub static STICKERS: &[(&str, &str, &[u8])] = &[\n");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        let mut packs: Vec<_> = std::fs::read_dir(&root).into_iter().flatten().flatten().filter(|d| d.path().is_dir()).collect();
        packs.sort_by_key(|d| d.file_name());
        for pack in packs {
            // The club's artwork is not ours to publish on Google Play.
            if pack.file_name() == "amedspor" {
                continue;
            }
            let mut files: Vec<_> = std::fs::read_dir(pack.path())
                .into_iter()
                .flatten()
                .flatten()
                .map(|f| f.path())
                .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("webm")))
                .collect();
            files.sort();
            for f in files {
                let _ = writeln!(
                    code,
                    "    ({:?}, {:?}, include_bytes!({:?})),",
                    pack.file_name().to_string_lossy(),
                    f.file_name().unwrap().to_string_lossy(),
                    f.display().to_string()
                );
            }
        }
    }
    code.push_str("];\n");
    std::fs::write(out, code).unwrap();
}
