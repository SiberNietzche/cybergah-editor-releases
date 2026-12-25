//! Tiny loopback HTTP server that streams local media files to the webview.
//!
//! Tauri's asset protocol on Windows pushes every byte range through the
//! WebView2 custom-scheme bridge, which makes seeking and playing several
//! videos at once stutter. A plain HTTP server with byte-range support lets the
//! browser's media stack fetch and buffer files the way it does on the web.
//!
//! Safety: it listens on 127.0.0.1 only, every URL carries a random per-run
//! token, and only media/image file types are served.

use std::collections::hash_map::RandomState;
use std::fs::File;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

static BASE: OnceLock<Option<String>> = OnceLock::new();

/// Base URL ("http://127.0.0.1:PORT/TOKEN/"), starting the server on first use.
/// None if the server could not start (the app then falls back to the asset protocol).
pub fn base_url() -> Option<String> {
    BASE.get_or_init(|| start().ok()).clone()
}

fn token() -> String {
    let mut out = String::new();
    for i in 0..2u64 {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(i ^ std::process::id() as u64);
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out
}

fn start() -> std::io::Result<String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    let tok = token();
    let prefix = format!("/{tok}/");
    std::thread::Builder::new().name("media-server".into()).spawn(move || {
        for stream in listener.incoming().flatten() {
            let prefix = prefix.clone();
            let _ = std::thread::Builder::new().name("media-conn".into()).spawn(move || {
                if let Err(e) = serve(stream, &prefix) { eprintln!("media-server: {e}"); }
            });
        }
    })?;
    Ok(format!("http://127.0.0.1:{port}/{tok}/"))
}

fn content_type(path: &std::path::Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "3gp" => "video/3gpp",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "ogv" => "video/ogg",
        "mp3" => "audio/mpeg",
        "m4a" | "aac" => "audio/mp4",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        _ => return None,
    })
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let h = std::str::from_utf8(&b[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Parses "bytes=a-b" / "bytes=a-" / "bytes=-n" into an inclusive range.
fn parse_range(v: &str, len: u64) -> Option<(u64, u64)> {
    let r = v.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = r.split_once('-')?;
    if len == 0 {
        return None;
    }
    let (s, e) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        (len.saturating_sub(n), len - 1)
    } else {
        let s: u64 = a.parse().ok()?;
        let e = if b.is_empty() { len - 1 } else { b.parse::<u64>().ok()?.min(len - 1) };
        (s, e)
    };
    (s <= e && s < len).then_some((s, e))
}

fn head(stream: &mut TcpStream, status: &str, extra: &[(&str, String)]) -> std::io::Result<()> {
    let mut h = format!(
        "HTTP/1.1 {status}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nCache-Control: no-store\r\n"
    );
    for (k, v) in extra {
        h.push_str(&format!("{k}: {v}\r\n"));
    }
    h.push_str("\r\n");
    stream.write_all(h.as_bytes())
}

/// One request line, at most 16 KB: a longer one ends the connection.
fn read_line_capped(reader: &mut BufReader<TcpStream>, line: &mut String) -> std::io::Result<usize> {
    let n = reader.by_ref().take(16 * 1024).read_line(line)?;
    if n > 0 && !line.ends_with('\n') {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "request line too long"));
    }
    Ok(n)
}

fn serve(stream: TcpStream, prefix: &str) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(60)))?;
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut out = stream;
    // Keep-alive: the media stack issues many range requests on one connection.
    loop {
        let mut line = String::new();
        if read_line_capped(&mut reader, &mut line)? == 0 {
            return Ok(());
        }
        let mut parts = line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let target = parts.next().unwrap_or("").to_string();
        let mut range: Option<String> = None;
        let mut close = false;
        loop {
            let mut h = String::new();
            if read_line_capped(&mut reader, &mut h)? == 0 {
                return Ok(());
            }
            let h = h.trim_end();
            if h.is_empty() {
                break;
            }
            if let Some((k, v)) = h.split_once(':') {
                let k = k.trim().to_ascii_lowercase();
                if k == "range" {
                    range = Some(v.trim().to_string());
                } else if k == "connection" && v.trim().eq_ignore_ascii_case("close") {
                    close = true;
                }
            }
        }

        if method == "OPTIONS" {
            head(&mut out, "204 No Content", &[("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS".into()), ("Content-Length", "0".into())])?;
            if close {
                return Ok(());
            }
            continue;
        }
        let path = target
            .split('?')
            .next()
            .and_then(|p| p.strip_prefix(prefix))
            .and_then(percent_decode)
            // Files on this computer only (no network shares: see `uri::is_local_path`).
            .filter(|p| crate::uri::is_local_path(p))
            .map(PathBuf::from);
        let file = path.as_ref().and_then(|p| content_type(p).map(|ct| (p, ct))).and_then(|(p, ct)| File::open(p).ok().map(|f| (f, ct)));
        let Some((mut file, ct)) = file.filter(|_| method == "GET" || method == "HEAD") else {
            head(&mut out, "404 Not Found", &[("Content-Length", "0".into())])?;
            if close {
                return Ok(());
            }
            continue;
        };
        let len = file.metadata()?.len();
        let (status, s, e) = match range.as_deref() {
            Some(r) => match parse_range(r, len) {
                Some((s, e)) => ("206 Partial Content", s, e),
                None => {
                    head(&mut out, "416 Range Not Satisfiable", &[("Content-Range", format!("bytes */{len}")), ("Content-Length", "0".into())])?;
                    continue;
                }
            },
            None => ("200 OK", 0, len.saturating_sub(1)),
        };
        let n = if len == 0 { 0 } else { e - s + 1 };
        let mut hdr = vec![("Content-Type", ct.to_string()), ("Accept-Ranges", "bytes".into()), ("Content-Length", n.to_string())];
        if status.starts_with("206") {
            hdr.push(("Content-Range", format!("bytes {s}-{e}/{len}")));
        }
        head(&mut out, status, &hdr)?;
        if method == "GET" && n > 0 {
            file.seek(SeekFrom::Start(s))?;
            let mut left = n;
            let mut buf = vec![0u8; 256 * 1024];
            while left > 0 {
                let want = left.min(buf.len() as u64) as usize;
                let got = file.read(&mut buf[..want])?;
                if got == 0 {
                    break;
                }
                // The browser often drops a connection mid-body after a seek: that's fine.
                out.write_all(&buf[..got])?;
                left -= got as u64;
            }
        }
        if close {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_and_decoding() {
        assert_eq!(parse_range("bytes=0-", 100), Some((0, 99)));
        assert_eq!(parse_range("bytes=10-19", 100), Some((10, 19)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=50-500", 100), Some((50, 99)));
        assert_eq!(parse_range("bytes=200-", 100), None);
        assert_eq!(percent_decode("C%3A%5CUsers%5Ca%20b.mp4").as_deref(), Some("C:\\Users\\a b.mp4"));
        assert_eq!(percent_decode("%C3%BC").as_deref(), Some("\u{fc}"));
    }

    #[test]
    fn serves_ranges_over_http() {
        let dir = std::env::temp_dir().join("kurgu-mediaserver-test");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a b.mp4");
        std::fs::write(&f, (0..=255u8).cycle().take(5000).collect::<Vec<_>>()).unwrap();
        let base = base_url().unwrap();
        let (host, rest) = base.trim_start_matches("http://").split_once('/').unwrap();
        let enc: String = f.display().to_string().bytes().map(|b| format!("%{b:02X}")).collect();
        let mut s = TcpStream::connect(host).unwrap();
        // Two requests on one connection (keep-alive), the second a range.
        write!(s, "GET /{rest}{enc} HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
        write!(s, "GET /{rest}{enc} HTTP/1.1\r\nHost: x\r\nRange: bytes=10-13\r\nConnection: close\r\n\r\n").unwrap();
        let mut body = Vec::new();
        s.read_to_end(&mut body).unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(text.starts_with("HTTP/1.1 200 OK"), "{text}");
        assert!(text.contains("Content-Length: 5000"));
        assert!(text.contains("HTTP/1.1 206 Partial Content") && text.contains("Content-Range: bytes 10-13/5000"));
        assert_eq!(&body[body.len() - 4..], &[10, 11, 12, 13]);
        // Wrong token or a non-media file: 404.
        let mut s = TcpStream::connect(host).unwrap();
        write!(s, "GET /nottoken/{enc} HTTP/1.1\r\nConnection: close\r\n\r\n").unwrap();
        let mut r = String::new();
        s.read_to_string(&mut r).unwrap();
        assert!(r.starts_with("HTTP/1.1 404"), "{r}");
    }
}
