//! Media analysis for the smart tools: silence, scene changes and beats.
//! Everything uses FFmpeg on this computer; times are relative to `start`.

use crate::error::{AppError, AppResult};
use crate::ffmpeg::{command, tools};
use serde::Serialize;
use std::io::Read;
use std::process::Stdio;

fn ts(v: f64) -> String {
    format!("{v:.3}")
}

/// Silent spans `[start, end]` (seconds) quieter than `noise_db` for at least `min_silence`.
pub fn silences(path: &str, start: f64, duration: f64, noise_db: f64, min_silence: f64) -> AppResult<Vec<(f64, f64)>> {
    crate::uri::check_local(path)?;
    let t = tools()?;
    let out = command(&t.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-ss", &ts(start), "-t", &ts(duration), "-i"])
        .arg(path)
        .args(["-vn", "-af", &format!("silencedetect=n={noise_db}dB:d={}", ts(min_silence.max(0.05))), "-f", "null", "-"])
        .stdin(Stdio::null())
        .output()?;
    let log = String::from_utf8_lossy(&out.stderr);
    let mut spans = Vec::new();
    let mut open: Option<f64> = None;
    for line in log.lines() {
        if let Some(i) = line.find("silence_start: ") {
            open = line[i + 15..].split_whitespace().next().and_then(|v| v.parse().ok());
        } else if let Some(i) = line.find("silence_end: ") {
            let end: Option<f64> = line[i + 13..].split_whitespace().next().and_then(|v| v.parse().ok());
            if let (Some(s), Some(e)) = (open.take(), end) {
                spans.push((s.max(0.0), e.min(duration)));
            }
        }
    }
    // Silence that runs to the end of the range never gets a `silence_end`.
    if let Some(s) = open {
        if duration - s >= min_silence {
            spans.push((s, duration));
        }
    }
    Ok(spans)
}

/// Times (seconds) where the picture changes scene. `threshold` 0..1 (0.3 typical).
pub fn scenes(path: &str, start: f64, duration: f64, threshold: f64) -> AppResult<Vec<f64>> {
    crate::uri::check_local(path)?;
    let t = tools()?;
    let out = command(&t.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-ss", &ts(start), "-t", &ts(duration), "-i"])
        .arg(path)
        .args([
            "-an",
            "-vf",
            &format!("scale=320:-2,select='gt(scene\\,{})',showinfo", threshold.clamp(0.05, 0.95)),
            "-f",
            "null",
            "-",
        ])
        .stdin(Stdio::null())
        .output()?;
    let log = String::from_utf8_lossy(&out.stderr);
    let mut cuts = Vec::new();
    for line in log.lines().filter(|l| l.contains("Parsed_showinfo")) {
        if let Some(i) = line.find("pts_time:") {
            if let Some(v) = line[i + 9..].split_whitespace().next().and_then(|v| v.parse::<f64>().ok()) {
                cuts.push(v);
            }
        }
    }
    Ok(cuts)
}

#[derive(Debug, Clone, Serialize)]
pub struct Beats {
    pub bpm: f64,
    /// Beat times (seconds).
    pub beats: Vec<f64>,
}

/// Beat tracking: onset strength from a low-passed energy envelope, tempo by
/// autocorrelation, then a beat grid snapped to nearby onsets.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Loudness {
    /// Integrated loudness, LUFS (-70 when silent).
    pub lufs: f64,
    /// True peak, dBFS.
    pub peak: f64,
}

/// EBU R128 loudness and true peak of a source span.
pub fn loudness(path: &str, start: f64, duration: f64) -> AppResult<Loudness> {
    crate::uri::check_local(path)?;
    let t = tools()?;
    let out = command(&t.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-loglevel", "info", "-ss", &ts(start), "-t", &ts(duration), "-i"])
        .arg(path)
        .args(["-vn", "-af", "ebur128=peak=true", "-f", "null", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .output()?;
    Ok(parse_loudness(&String::from_utf8_lossy(&out.stderr)))
}

fn parse_loudness(log: &str) -> Loudness {
    // The summary comes last: "I: -23.4 LUFS" and, under "True peak:", "Peak: -3.1 dBFS".
    let summary = log.rsplit("Summary:").next().unwrap_or(log);
    let num = |key: &str| {
        summary
            .lines()
            .find_map(|l| l.trim().strip_prefix(key))
            .and_then(|v| v.split_whitespace().next())
            .and_then(|v| v.parse::<f64>().ok())
    };
    Loudness { lufs: num("I:").unwrap_or(-70.0).max(-70.0), peak: num("Peak:").unwrap_or(-70.0).max(-70.0) }
}

pub fn beats(path: &str, start: f64, duration: f64) -> AppResult<Beats> {
    crate::uri::check_local(path)?;
    const RATE: usize = 11025;
    const HOP: usize = 256; // ~23 ms
    let t = tools()?;
    let mut child = command(&t.ffmpeg)
        .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-ss", &ts(start), "-t", &ts(duration), "-i"])
        .arg(path)
        .args(["-vn", "-ac", "1", "-af", "lowpass=f=1500", "-ar", &RATE.to_string(), "-f", "s16le", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut raw = Vec::new();
    child.stdout.take().ok_or_else(|| AppError::Other("no stdout".into()))?.read_to_end(&mut raw)?;
    let _ = child.wait();
    let samples: Vec<f32> = raw.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
    let frames = samples.len() / HOP;
    if frames < 16 {
        return Ok(Beats { bpm: 0.0, beats: vec![] });
    }
    let fps = RATE as f64 / HOP as f64;
    // Log energy per hop → half-wave rectified difference = onset strength.
    let energy: Vec<f64> = (0..frames)
        .map(|i| {
            let s = &samples[i * HOP..(i + 1) * HOP];
            (s.iter().map(|x| (*x as f64) * (*x as f64)).sum::<f64>() / HOP as f64 + 1e-9).ln()
        })
        .collect();
    let mut onset = vec![0.0; frames];
    for i in 1..frames {
        onset[i] = (energy[i] - energy[i - 1]).max(0.0);
    }
    // Remove the local mean so steady loud passages do not count as onsets.
    let win = (fps * 0.5) as usize;
    let mut env = vec![0.0; frames];
    for i in 0..frames {
        let a = i.saturating_sub(win);
        let b = (i + win).min(frames - 1);
        let mean = onset[a..=b].iter().sum::<f64>() / (b - a + 1) as f64;
        env[i] = (onset[i] - mean).max(0.0);
    }
    // Tempo: autocorrelation peak between 60 and 180 BPM (mild preference for ~120).
    let (lo, hi) = ((fps * 60.0 / 180.0) as usize, (fps * 60.0 / 60.0) as usize);
    let mut best = (0usize, 0.0f64);
    for lag in lo.max(1)..=hi.min(frames - 1) {
        let mut acc = 0.0;
        for i in lag..frames {
            acc += env[i] * env[i - lag];
        }
        let bpm = 60.0 * fps / lag as f64;
        let w = (-((bpm / 120.0).log2().powi(2)) / 0.5).exp(); // log-Gaussian prior
        let score = acc * w;
        if score > best.1 {
            best = (lag, score);
        }
    }
    // Sub-frame period by parabolic interpolation of the autocorrelation peak.
    let ac = |lag: usize| -> f64 { (lag..frames).map(|i| env[i] * env[i - lag]).sum() };
    let lag = best.0.max(2);
    let (y0, y1, y2) = (ac(lag - 1), ac(lag), ac((lag + 1).min(frames - 1)));
    let denom = y0 - 2.0 * y1 + y2;
    let period = if denom.abs() > 1e-12 { lag as f64 + 0.5 * (y0 - y2) / denom } else { lag as f64 };
    let period = period.clamp(lo.max(1) as f64, hi as f64);

    // Track beats: start at the strongest onset of the first period, then
    // predict the next one a period later and snap to the strongest onset
    // nearby (follows small tempo drift instead of a fixed grid).
    let max_env = env.iter().cloned().fold(0.0, f64::max).max(1e-12);
    let first_end = (period.ceil() as usize).min(frames - 1);
    let mut pos = (0..=first_end).max_by(|a, b| env[*a].total_cmp(&env[*b])).unwrap_or(0) as f64;
    let win = (period / 4.0).max(1.0);
    let mut out = Vec::new();
    while (pos as usize) < frames {
        out.push(pos / fps);
        let pred = pos + period;
        let a = (pred - win).max(0.0) as usize;
        let b = ((pred + win) as usize).min(frames - 1);
        if a > b {
            break;
        }
        let j = (a..=b).max_by(|x, y| env[*x].total_cmp(&env[*y])).unwrap_or(pred as usize);
        pos = if env[j] > 0.15 * max_env { j as f64 } else { pred };
    }
    Ok(Beats { bpm: (60.0 * fps / period * 10.0).round() / 10.0, beats: out })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Synthetic material: a 120 BPM click track, silence gaps, and a scene cut.
    #[test]
    #[ignore]
    fn e2e_analysis() {
        let t = tools().expect("ffmpeg required");
        let dir = std::env::temp_dir().join("kurgu-e2e-analysis");
        std::fs::create_dir_all(&dir).unwrap();
        // 0-2 s tone, 2-3 s silence, 3-5 s tone.
        let audio = dir.join("gaps.wav");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:d=5", "-af", "volume=enable='between(t,2,3)':volume=0"])
            .arg(&audio)
            .status()
            .unwrap()
            .success());
        let s = silences(audio.to_str().unwrap(), 0.0, 5.0, -35.0, 0.5).unwrap();
        println!("silences {s:?}");
        assert_eq!(s.len(), 1);
        assert!((s[0].0 - 2.0).abs() < 0.1 && (s[0].1 - 3.0).abs() < 0.1, "{s:?}");

        // Clicks every 0.5 s = 120 BPM.
        let clicks = dir.join("clicks.wav");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "aevalsrc='if(lt(mod(t,0.5),0.03),sin(2*PI*100*t),0)':s=44100:d=8"])
            .arg(&clicks)
            .status()
            .unwrap()
            .success());
        let b = beats(clicks.to_str().unwrap(), 0.0, 8.0).unwrap();
        println!("bpm {} beats {:?}", b.bpm, &b.beats[..b.beats.len().min(6)]);
        assert!((b.bpm - 120.0).abs() < 6.0, "bpm {}", b.bpm);

        // Two different pictures: cut at 2 s.
        let video = dir.join("cut.mp4");
        assert!(command(&t.ffmpeg)
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x240:d=2", "-f", "lavfi", "-i", "testsrc2=s=320x240:d=2",
                   "-filter_complex", "[0][1]concat=n=2:v=1:a=0", "-pix_fmt", "yuv420p"])
            .arg(&video)
            .status()
            .unwrap()
            .success());
        let c = scenes(video.to_str().unwrap(), 0.0, 4.0, 0.3).unwrap();
        println!("scenes {c:?}");
        assert!(c.iter().any(|t| (t - 2.0).abs() < 0.1), "{c:?}");
    }
}
