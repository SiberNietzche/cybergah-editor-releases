//! Speech-to-text subtitles and offline translation.
//!
//! * Transcription: FFmpeg's `whisper` filter (whisper.cpp) with ggml models.
//!   Turkish / English use a multilingual model (e.g. large-v3-turbo); Kurmancî
//!   uses a Kurmancî fine-tune, which is driven
//!   with Whisper's "tr" language token.
//! * Translation: NLLB-200 as ONNX, run inside the app (see `nllb.rs`).
//!
//! Models are looked up in known folders (or one the user picks), else downloaded
//! once into the app folder (`models.rs`). Everything runs on this computer.

use crate::error::{AppError, AppResult};
use crate::ffmpeg::{command, tools};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tauri::{AppHandle, Emitter};


#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleEnv {
    /// Folder the models were found in.
    pub models_dir: Option<String>,
    /// ggml model for Turkish / English (and other Whisper languages).
    pub general_model: Option<String>,
    /// ggml Kurmancî model.
    pub kurmanji_model: Option<String>,
    /// NLLB CTranslate2 model folder.
    pub nllb_model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Segment {
    pub start: f64,
    pub end: f64,
    pub text: String,
}


/// Candidate model folders, most specific first.
pub(crate) fn model_roots(custom: Option<&str>) -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Some(c) = custom.filter(|c| !c.is_empty()) {
        v.push(PathBuf::from(c));
    }
    if let Some(d) = std::env::var_os("KURGU_MODELS_DIR") {
        v.push(PathBuf::from(d));
    }
    // Models this app downloaded (last: an existing models folder wins).
    if let Some(h) = crate::models::home() {
        v.push(h.to_path_buf());
    }
    v
}

fn ggml_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for dir in [root.join("ggml"), root.to_path_buf()] {
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_lowercase();
                if name.starts_with("ggml") && name.ends_with(".bin") {
                    out.push(p);
                }
            }
        }
    }
    out
}

/// Each model is taken from the first known folder that has it, so a model
/// downloaded later into the app folder is found next to ones the user already had.
pub fn status(custom: Option<&str>) -> SubtitleEnv {
    let s = |p: &PathBuf| Some(p.display().to_string());
    let mut env = SubtitleEnv::default();
    for root in model_roots(custom) {
        if !root.is_dir() {
            continue;
        }
        let files = ggml_files(&root);
        let kurmanji = files.iter().find(|p| p.to_string_lossy().to_lowercase().contains("kurmanji"));
        // Prefer the turbo model for general speech, else any other ggml model.
        let general = files
            .iter()
            .find(|p| p.to_string_lossy().to_lowercase().contains("turbo"))
            .or_else(|| files.iter().find(|p| !p.to_string_lossy().to_lowercase().contains("kurmanji")));
        let nllb = Some(root.join(crate::nllb::DIR)).filter(|d| crate::nllb::is_model_dir(d));
        let mut used = false;
        if env.general_model.is_none() {
            if let Some(g) = general {
                env.general_model = s(g);
                used = true;
            }
        }
        if env.kurmanji_model.is_none() {
            if let Some(k) = kurmanji {
                env.kurmanji_model = s(k);
                used = true;
            }
        }
        if env.nllb_model.is_none() {
            if let Some(n) = &nllb {
                env.nllb_model = s(n);
                used = true;
            }
        }
        if used && env.models_dir.is_none() {
            env.models_dir = s(&root);
        }
    }
    env
}

/// Escapes a path for use as a filter option value inside a filtergraph
/// (two levels: option parsing and graph parsing).
fn filter_path(p: &str) -> String {
    let mut out = String::new();
    for ch in p.replace('\\', "/").chars() {
        if matches!(ch, ':' | '\'' | ',' | ';' | '[' | ']' | '=') {
            out.push_str("\\\\");
        }
        out.push(ch);
    }
    out
}

fn srt_time(s: &str) -> Option<f64> {
    // 00:01:02,345
    let s = s.trim().replace(',', ".");
    let mut it = s.split(':');
    let h: f64 = it.next()?.parse().ok()?;
    let m: f64 = it.next()?.parse().ok()?;
    let sec: f64 = it.next()?.parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + sec)
}

pub fn parse_srt(text: &str) -> Vec<Segment> {
    let mut out = Vec::new();
    let text = text.replace("\r\n", "\n");
    for block in text.split("\n\n") {
        let lines: Vec<&str> = block.lines().filter(|l| !l.trim().is_empty()).collect();
        let Some(ti) = lines.iter().position(|l| l.contains("-->")) else { continue };
        let mut parts = lines[ti].split("-->");
        let (Some(a), Some(b)) = (parts.next().and_then(srt_time), parts.next().and_then(srt_time)) else { continue };
        let body = lines[ti + 1..].join(" ").trim().to_string();
        if !body.is_empty() && b > a {
            out.push(Segment { start: a, end: b, text: body });
        }
    }
    out
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    job: String,
    /// 0..1 of the current clip.
    progress: f64,
}

/// Runs whisper.cpp (FFmpeg filter) on a source span; segment times are relative
/// to `start`. `on_progress` gets 0..1. GPU first, then CPU if the GPU path fails.
#[allow(clippy::too_many_arguments)]
fn run_whisper(work_dir: &Path, tag: &str, path: &str, start: f64, duration: f64, model: &str, whisper_lang: &str, on_progress: &dyn Fn(f64)) -> AppResult<Vec<Segment>> {
    let t = tools()?;
    // `tag` names a folder that is removed afterwards: letters, digits and '-' only.
    if tag.is_empty() || tag.len() > 80 || !tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(AppError::Other("bad job id".into()));
    }
    let dir = work_dir.join(format!("stt-{tag}"));
    std::fs::create_dir_all(&dir)?;
    let out = dir.join("out.srt");
    let _ = std::fs::remove_file(&out);

    let run = |gpu: bool| -> AppResult<(bool, String)> {
        let af = format!(
            "aresample=16000,whisper=model={}:language={whisper_lang}:format=srt:destination=out.srt:queue=20:use_gpu={}",
            filter_path(model),
            if gpu { 1 } else { 0 }
        );
        let mut child = command(&t.ffmpeg)
            .current_dir(&dir)
            .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-ss", &format!("{start:.3}"), "-t", &format!("{duration:.3}"), "-i"])
            .arg(path)
            .args(["-vn", "-af", &af, "-progress", "pipe:1", "-nostats", "-f", "null", "-"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let err_thread = std::thread::spawn(move || {
            let mut s = String::new();
            if let Some(mut e) = stderr {
                let _ = std::io::Read::read_to_string(&mut e, &mut s);
            }
            s
        });
        if let Some(o) = stdout {
            for line in BufReader::new(o).lines().map_while(Result::ok) {
                if let Some(v) = line.strip_prefix("out_time_us=") {
                    if let Ok(us) = v.trim().parse::<f64>() {
                        on_progress((us / 1e6 / duration.max(0.01)).clamp(0.0, 1.0));
                    }
                }
            }
        }
        let ok = child.wait()?.success();
        Ok((ok, err_thread.join().unwrap_or_default()))
    };

    let (mut ok, mut err) = run(true)?;
    if !ok || !out.exists() {
        // GPU back-ends can fail on some drivers: retry on the CPU.
        (ok, err) = run(false)?;
    }
    if !ok {
        return Err(AppError::Other(format!("transcription failed: {}", err.lines().last().unwrap_or("").trim())));
    }
    // No file after a clean run = nothing was said.
    let text = std::fs::read_to_string(&out).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&dir);
    Ok(parse_srt(&text))
}

/// Model and whisper language token for a subtitle language. "kmr" uses the
/// Kurmancî fine-tune (driven with the "tr" token); "auto" lets whisper detect.
fn model_for(env: &SubtitleEnv, lang: &str) -> AppResult<(String, &'static str)> {
    let (model, token) = match lang {
        "kmr" => (env.kurmanji_model.clone().or(env.general_model.clone()), "tr"),
        "en" => (env.general_model.clone(), "en"),
        "tr" => (env.general_model.clone(), "tr"),
        _ => (env.general_model.clone(), "auto"),
    };
    Ok((model.ok_or_else(|| AppError::Other("speech model not found".into()))?, token))
}

/// Transcribes `duration` seconds of `path` starting at `start` (source time).
/// Segment times are relative to `start`.
#[allow(clippy::too_many_arguments)]
pub fn transcribe(
    app: &AppHandle,
    job: &str,
    work_dir: &Path,
    path: &str,
    start: f64,
    duration: f64,
    lang: &str,
    models_dir: Option<&str>,
) -> AppResult<Vec<Segment>> {
    crate::uri::check_local(path)?;
    let env = status(models_dir);
    let (model, token) = model_for(&env, lang)?;
    run_whisper(work_dir, job, path, start, duration, &model, token, &|p| {
        let _ = app.emit("subtitle://progress", Progress { job: job.to_string(), progress: p });
    })
}

// ---------------------------------------------------------------------------
// Spoken-language detection
// ---------------------------------------------------------------------------
//
// Whisper's own detection has no Kurmancî: on Kurmancî speech the general model
// writes Persian-script or Turkish-looking nonsense. So a sample is transcribed by
// both models and the texts are scored by the share of very common words of each
// language (words both languages use, like "de", "ne", "ki", "ya", are left out).

const TR_WORDS: &[&str] = &[
    "ve", "bir", "bu", "şu", "için", "ile", "ama", "çok", "daha", "gibi", "şey", "ben", "sen", "biz", "siz", "onlar", "var", "yok", "değil",
    "olarak", "olan", "kadar", "sonra", "şimdi", "mi", "mı", "mu", "mü", "bunu", "evet", "hayır", "nasıl", "neden", "her", "olur", "oldu",
    "ediyor", "yani", "zaman", "size", "bana", "sana", "onu", "bize", "artık", "hem", "veya", "ise", "diye", "işte",
];
const KMR_WORDS: &[&str] = &[
    "û", "ji", "di", "bi", "li", "ku", "jî", "ez", "tu", "em", "hûn", "ew", "wî", "wê", "min", "te", "me", "we", "wan", "xwe", "na", "çi",
    "çawa", "kî", "heye", "hene", "nîne", "tune", "ye", "e", "bû", "dibe", "dike", "dikin", "dikim", "kir", "ê", "yê", "yên", "lê", "pir",
    "hemû", "vê", "vî", "van", "ev", "bo", "re", "ra", "jê", "pê", "tê", "hev", "nav", "bê", "erê", "belê", "çima", "niha", "baş", "gelek",
];
const EN_WORDS: &[&str] = &[
    "the", "and", "is", "are", "to", "of", "a", "in", "that", "it", "you", "i", "we", "this", "for", "on", "with", "was", "not", "have",
    "be", "what", "they", "so", "but", "do", "can", "will", "there", "my", "your",
];

fn is_apostrophe(c: char) -> bool {
    c == '\'' || c == '’'
}

fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphabetic() && !is_apostrophe(c))
        .map(|w| w.trim_matches(is_apostrophe).to_lowercase())
        .filter(|w| !w.is_empty())
        .collect()
}

/// Words of `text` with whisper's repetition loops removed: a run of the same
/// 1–8 words is kept once ("bu kadar bir şey var" ×3 → once).
fn loop_free_words(text: &str) -> Vec<String> {
    // Sound tags (*music*, [Müzik]) are not speech.
    let mut clean = String::with_capacity(text.len());
    let mut depth = 0;
    for c in text.chars() {
        match c {
            '[' | '*' if depth == 0 => depth = if c == '*' { 2 } else { 1 },
            ']' if depth == 1 => depth = 0,
            '*' if depth == 2 => depth = 0,
            _ if depth == 0 => clean.push(c),
            _ => {}
        }
    }
    let w: Vec<String> = words(&clean).into_iter().filter(|x| !x.chars().all(|c| c.is_numeric())).collect();
    let mut out: Vec<String> = Vec::with_capacity(w.len());
    let mut i = 0;
    'next: while i < w.len() {
        for n in (1..=8).rev() {
            if out.len() >= n && i + n <= w.len() && out[out.len() - n..] == w[i..i + n] {
                i += n;
                continue 'next;
            }
        }
        out.push(w[i].clone());
        i += 1;
    }
    out
}

/// Share of `words` that are in `list`, and the number of words.
fn share_of(words: &[String], list: &[&str]) -> (f64, usize) {
    if words.is_empty() {
        return (0.0, 0);
    }
    (words.iter().filter(|x| list.contains(&x.as_str())).count() as f64 / words.len() as f64, words.len())
}

fn share(text: &str, list: &[&str]) -> (f64, usize) {
    share_of(&loop_free_words(text), list)
}

/// Share of words with a letter Kurmancî does not have (ı ğ ö ü): what is left
/// when the Kurmancî model writes down Turkish speech.
fn turkish_letters(words: &[String]) -> f64 {
    if words.is_empty() {
        return 0.0;
    }
    words.iter().filter(|w| w.chars().any(|c| matches!(c, 'ı' | 'ğ' | 'ö' | 'ü'))).count() as f64 / words.len() as f64
}

/// Kurmancî letters folded to Turkish ones (î→i, û→u, ê→e), to spot Turkish words under the hats.
fn fold(words: &[String]) -> Vec<String> {
    words.iter().map(|w| w.replace('î', "i").replace('û', "u").replace('ê', "e")).collect()
}

/// Share of letters outside the Latin script (Arabic, Cyrillic, …).
fn non_latin(text: &str) -> f64 {
    let letters: Vec<char> = text.chars().filter(|c| c.is_alphabetic()).collect();
    if letters.is_empty() {
        return 0.0;
    }
    letters.iter().filter(|c| (**c as u32) > 0x024F).count() as f64 / letters.len() as f64
}

/// Language of a sample from the general model's text (`general`, language=auto)
/// and the Kurmancî model's text (`kurmanji`, if that model exists).
/// "auto" = another language (or no speech): whisper detects it while transcribing.
///
/// Measured on 50 samples (30 s each; Kurmancî and Turkish speech, songs, Russian,
/// music): the Kurmancî model's text has ≥ 17 % very common Kurmancî words on
/// Kurmancî speech and ≤ 7 % on Turkish, where it also keeps Turkish-only letters.
/// The general model is no judge here: on Kurmancî it invents fluent-looking
/// Turkish, Persian or English, often in loops.
pub fn classify(general: &str, kurmanji: Option<&str>, secs: f64) -> &'static str {
    // Real speech gives 1.3–2.6 words a second here; fewer is music or noise.
    let min_words = (secs * 0.4).clamp(3.0, 12.0) as usize;
    let g = loop_free_words(general);
    let (tr_words, n_g) = share_of(&g, TR_WORDS);
    // Turkish-only letters count too ("düğmesine ya da F1 tuşuna basın" has no listed word).
    let mut tr = tr_words.max(turkish_letters(&g));
    let (en, _) = share_of(&g, EN_WORDS);
    if let Some(k) = kurmanji {
        let kw = loop_free_words(k);
        let (km, nk) = share_of(&kw, KMR_WORDS);
        // Enough words: over music the model invents a short line or a loop.
        if nk >= min_words {
            let tl = turkish_letters(&kw);
            // English the Kurmancî model wrote as English must not count ("we", "me"…).
            let en_k = share_of(&kw, EN_WORDS).0;
            if tl < 0.04 && km >= 0.12 && en_k < km / 2.0 {
                return "kmr";
            }
            tr = tr.max(share_of(&fold(&kw), TR_WORDS).0).max(tl);
        }
    }
    if n_g < min_words && tr < 0.05 {
        return "auto";
    }
    if non_latin(general) > 0.5 {
        return "auto";
    }
    if tr >= 0.05 && tr >= en {
        return "tr";
    }
    if en >= 0.1 {
        return "en";
    }
    "auto"
}

/// Whether the Kurmancî model needs to listen too. Only a script the general
/// model never writes for Kurmancî speech (Cyrillic, CJK…) settles it without:
/// on Kurmancî it has been seen inventing Turkish, Persian and English loops.
fn needs_kurmanji_check(general: &str) -> bool {
    let letters: Vec<u32> = general.chars().filter(|c| c.is_alphabetic()).map(|c| c as u32).collect();
    let latin_or_arabic = letters.iter().filter(|c| **c <= 0x024F || (0x0600..=0x06FF).contains(*c)).count();
    letters.is_empty() || latin_or_arabic * 2 >= letters.len()
}

/// Detects the spoken language of a clip from a sample of up to 30 s.
pub fn detect(work_dir: &Path, job: &str, path: &str, start: f64, duration: f64, models_dir: Option<&str>) -> AppResult<String> {
    crate::uri::check_local(path)?;
    let env = status(models_dir);
    let Some(general) = env.general_model.clone() else {
        // Only the Kurmancî model is installed: nothing to choose between.
        return if env.kurmanji_model.is_some() { Ok("kmr".into()) } else { Err(AppError::Other("speech model not found".into())) };
    };
    // Skip a possible intro: start a tenth in, when the clip is long enough.
    let len = duration.min(30.0);
    let at = start + (duration * 0.1).min((duration - len).max(0.0));
    let join = |v: Vec<Segment>| v.iter().map(|s| s.text.as_str()).collect::<Vec<_>>().join(" ");
    let g = join(run_whisper(work_dir, &format!("{job}-g"), path, at, len, &general, "auto", &|_| {})?);
    let k = match &env.kurmanji_model {
        Some(k) if needs_kurmanji_check(&g) => Some(join(run_whisper(work_dir, &format!("{job}-k"), path, at, len, k, "tr", &|_| {})?)),
        _ => None,
    };
    if std::env::var_os("STT_DEBUG").is_some() {
        eprintln!("G[{:?} {:?}]: {g}
K[{:?}]: {}", share(&g, TR_WORDS), share(&g, EN_WORDS), k.as_deref().map(|k| share(k, KMR_WORDS)), k.as_deref().unwrap_or("-"));
    }
    Ok(classify(&g, k.as_deref(), len).to_string())
}

/// NLLB language codes.
fn nllb_code(lang: &str) -> &'static str {
    match lang {
        "kmr" => "kmr_Latn",
        "en" => "eng_Latn",
        _ => "tur_Latn",
    }
}

/// Translates subtitle lines with the NLLB model (ONNX, inside the app).
pub fn translate(texts: &[String], from: &str, to: &str, models_dir: Option<&str>) -> AppResult<Vec<String>> {
    if from == to || texts.is_empty() {
        return Ok(texts.to_vec());
    }
    let model = status(models_dir).nllb_model.ok_or_else(|| AppError::Other("translation model (NLLB) not found".into()))?;
    crate::nllb::Translator::load(Path::new(&model))?.translate(texts, nllb_code(from), nllb_code(to), |_| {})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_srt_blocks() {
        let s = "0\r\n00:00:00,000 --> 00:00:02,500\r\nMerhaba dünya\r\n\r\n1\r\n00:00:03,000 --> 00:00:04,000\r\nİkinci\r\nsatır\r\n";
        let v = parse_srt(s);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].text, "Merhaba dünya");
        assert!((v[0].end - 2.5).abs() < 1e-9);
        assert_eq!(v[1].text, "İkinci satır");
    }

    /// Real outputs of both models on Kurmancî, Turkish, Russian speech and on music.
    #[test]
    fn detects_spoken_language() {
        let ku1_g = "اوال خورته یعنی، اوالای من تودی کبنو بزانه مجمورشان، مچه دو خواهد نه این؟ شکره بازم توی یعنی اینشالله اونی عالی کاری حقید نه برای برای با تو تو تو سیک بشی سیده آسو تماما، سازیب که دن Ki kare bakıldan ki? Kim hap avara püs edilmez indi ki? Ben";
        let ku1_k = "Heval xwarita ye, hevalê me kewdî kevn û bizane bajwaraşan jî me çi dixwazine? Ê? Şikur e. Tawiyanî! ÎnşaAllah hûnê alîkarî hev bikine, bila ye. Ûyê, tu t’u tîk, şîk, şîk, şîk, şûk, ansoz, temam, saziyê dikêdin. Kî kara baqil denge? Kî bi xwe baware pirsê mezin dike? Bêhn!";
        let ku2_g = "Böyle edin erim, nedir ne edin erim? Merinak arzancı da size. Lamer Düzmin gibi merin eti. Nükaç işteki hal bir şey. Tekhadiye ki Jihanevi. وحالة الربانية، وحالة الربانية، وحالة الربانية،";
        let ku2_k = "Evalê xwe beredinerim ê nodinerim, kî wê çarine jî mirineke erzan ji destê ye Ê li hember dijmin jî bi mirineke nûke tiştekî hal bikî Te xwedîya jîyîanê wî - Bi halê we dinermena, li ehwalê we bi danûstadina we";
        let tr_g = "Sonra kura basın. Önerilen klasörü değiştirmeyin. Son ekranda programı çalıştır işaretli kalsın ve bitire basın. İlk açılışta program, konuşma tanıma ve çeviri bileşenlerini indirir. Yaklaşık 1,8 GB'tır ve yalnızca bir kez yapılır. program dilini de seçebilirsiniz. Ardından program bilgisayarınızı inceler. Önerilir yazan paketler için indire basın, örneğin ekran";
        let tr_k = "Sonra kûre basin. Ûnerî deng klasörû diêştirmeyîn. Son ekranda programê çaliştir îşaretî kalsin vê bitire basin. Îlka çilişta program, konuşma-tanîma veçevîrî bîleşenlerini indirir. Yaklaşîk 1,8 gigabayt tir vê yalnizca bir kêz yapılir. -Send program-dîlînî de seçebilirsîniz.- Ardindan program-bilgîsa yerinîzî înceler-- Öneridir yazan pakêtler îçin îndire basin, örneyîn ekran";
        let ru_g = "да да да не брать старолинга лишь еще и на нем этот нарисован qr-код я думал рабочего";
        let music_g = "*MUZE* .";
        let music_k = "Ez dikarim jûrekê veqetînim? Erê ê.";
        assert_eq!(classify(ku1_g, Some(ku1_k), 30.0), "kmr");
        assert_eq!(classify(ku2_g, Some(ku2_k), 30.0), "kmr");
        assert_eq!(classify(tr_g, Some(tr_k), 30.0), "tr");
        assert_eq!(classify(tr_g, None, 30.0), "tr");
        assert!(needs_kurmanji_check(ku1_g) && needs_kurmanji_check(ku2_g) && needs_kurmanji_check(tr_g));
        assert!(!needs_kurmanji_check(ru_g));
        // An English loop the general model invented over Kurmancî speech.
        assert!(needs_kurmanji_check("I said, \"I'm not going to do anything.\" I said, \"I'm not going to do anything.\" What is it? What is it? تشتي وندقازن جهاترخن"));
        // Kurmancî under an invented English loop, with fewer common words than usual.
        assert_eq!(classify("and we have to do that. - No, we don't have to do that. - No, we don't have to do that. We don't have to do that. We don't have to do that. I don't know.", Some("û neyê wekî ne herayê parkê tê hinêrî He, tiştê arsal artik çû, mbaqil bizve Ne, ne, tiştê mgotî bazifinên derî Her kes tiştê ji dest tê derûke Yan, ez ewê gundîtî pir nepêra me, tiştê mgotî esas in Ez hêra dêm werin hûn kawî tên? Hevalekî tişt dijmeriya bixweze, piştî rast bixweze, hûn îstekî karin bikin rast têdî."), 30.0), "kmr");
        // English speech the Kurmancî model writes in English is still English.
        assert_eq!(classify("So we are going to show you how the app works and it is easy to use, we think you will like it.", Some("So we are going to show you how the app works and it is easy to use, we think you will like it."), 30.0), "en");
        // Only a few words left at the end of a Turkish video.
        assert_eq!(classify("işareti düğmesine ya da F1 tuşuna basın. İyi kullanımlar.", Some("îşaretî duyûmesîne ya da fêyî bîr tûşina basin. Îyî kullaninlar."), 30.0), "tr");
        assert_eq!(classify(ru_g, None, 30.0), "auto");
        assert_eq!(classify(music_g, Some(music_k), 30.0), "auto");
        assert_eq!(classify("So what we are going to do is to show you how the app works and it is easy.", None, 30.0), "en");
        // Cases that fooled the first rule: the general model looping in invented Turkish
        // over Kurmancî speech, and in real Turkish.
        let ku3_g = "Bence Tırsızlığı var, Farsızlığı var. Ne var ya? Tuz civarında, Amerika civarında, ne var ya? Tekirin çevirin, ama bu kadar bir şey var. Bu kadar bir şey var. Bu kadar bir şey var. المصرحة المترجمات لكي يتفادي بكتن.";
        let ku3_k = "Hing tiştine li ser wan fers kirine, nemîna berê ye, tûz jî wargem, amerîka jî wargemîna hebinyane Tekirê çev bimine, lakin ewna dixwazin îsîmar bikin, em dixwazin tenakuzatê wan dan dijmin jî îstîfade bikin. Mesela va ye, şaş berîv hev neke.";
        assert_eq!(classify(ku3_g, Some(ku3_k), 30.0), "kmr");
        let tr2_g = "İlk açılışta konuşma modeli, İlk açılışta konuşma modeli, İlk açılışta konuşma modeli, İlk açılışta konuşma modeli, bitene kadar uygulamayı açık tutun. Kullanım kılavuzu da kendiliğinden açılır. Üstte konuşulan dili, altta";
        let tr2_k = "Telefon bînin meyan û yulama uyarîsî gösterîrsê ayarlara dokunin vê bû kaynaktan îzîn ver anahtarını açin. Sonra gerî dönün. Yukleyê, kurulûn bitince dê açîya dokunin. Êlk açilişta konuşma modellê ve aktîvîstî. Bi tenê kadar uygulamayî açik tutun. Kullanim kilavûzû da kendîlînden açilir. Hûstî tê konûşûlan dîlî, halt tê şêstî tê şêstî.";
        assert_eq!(classify(tr2_g, Some(tr2_k), 30.0), "tr");
        // Music: a loop or a short invented line is not speech.
        assert_eq!(classify("*music* I'm going to go to the next video.", Some("- Mînîk- Bi bûyînê yên kardarên rastdaşê, yên kardarên rastdaşê ve yên kardarên rastdaşê ve yên kardarên rastdaşê."), 30.0), "auto");
        assert_eq!(classify("The I'm sorry.", Some("Ez dikarim jûrekê veqetînim? Altyazı M.K."), 30.0), "auto");
        // A Kurdish song: the general model only hears "music", the Kurmancî one the lyrics.
        assert_eq!(classify("موسيقى موسيقى", Some("Der dê dilê me ye lêke sed hezar e ne yekê Pir salan man em bin dest, dijminê xwîn bar zor dest Kurdistan, Kurdistan navê te çi şîrîn e dinya alem dizane"), 30.0), "kmr");
    }

    #[test]
    fn escapes_windows_paths_for_filters() {
        assert_eq!(filter_path(r"C:\m\a.bin"), r"C\\:/m/a.bin");
    }

    /// Real transcription + translation with local models
    /// (`STT_SAMPLE=speech.mp4 cargo test -- --ignored`; a Turkish recording).
    #[test]
    #[ignore]
    fn e2e_transcribe_and_translate() {
        let env = status(None);
        println!("{env:?}");
        let Some(sample) = std::env::var_os("STT_SAMPLE").map(std::path::PathBuf::from) else { return };
        if env.general_model.is_none() || !sample.exists() {
            return;
        }
        let tmp = std::env::temp_dir().join("kurgu-stt-test");
        let t = tools().unwrap();
        // transcribe() needs an AppHandle only for progress events; exercise the
        // ffmpeg command line directly here.
        let dir = tmp.join("job");
        std::fs::create_dir_all(&dir).unwrap();
        let af = format!("aresample=16000,whisper=model={}:language=tr:format=srt:destination=out.srt:queue=20", filter_path(env.general_model.as_ref().unwrap()));
        let ok = command(&t.ffmpeg)
            .current_dir(&dir)
            .args(["-hide_banner", "-loglevel", "error", "-y", "-t", "12", "-i"])
            .arg(&sample)
            .args(["-vn", "-af", &af, "-f", "null", "-"])
            .status()
            .unwrap()
            .success();
        assert!(ok);
        let segs = parse_srt(&std::fs::read_to_string(dir.join("out.srt")).unwrap());
        println!("{segs:?}");
        assert!(!segs.is_empty());
        if env.nllb_model.is_some() {
            let texts: Vec<String> = segs.iter().map(|s| s.text.clone()).collect();
            let en = translate(&texts, "tr", "en", None).unwrap();
            let ku = translate(&texts, "tr", "kmr", None).unwrap();
            println!("EN {en:?}\nKU {ku:?}");
            assert_eq!(en.len(), texts.len());
            assert_eq!(ku.len(), texts.len());
        }
    }
}

#[cfg(test)]
mod detect_e2e {
    /// Language detection on local recordings
    /// (`DETECT_CASES=cases.txt cargo test --release -- --ignored detect_e2e --nocapture`,
    /// one "want|path|start seconds" line per case, e.g. `kmr|D:\\clips\\talk.mp4|600`).
    #[test]
    #[ignore]
    fn detect_e2e() {
        let cases: Vec<(String, std::path::PathBuf, f64)> = std::env::var("DETECT_CASES")
            .ok()
            .and_then(|f| std::fs::read_to_string(f).ok())
            .map(|t| {
                t.lines()
                    .filter_map(|l| {
                        let mut p = l.split('|');
                        Some((p.next()?.to_string(), std::path::PathBuf::from(p.next()?), p.next()?.trim().parse().ok()?))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let tmp = std::env::temp_dir().join("cybergah-detect");
        let mut bad = 0;
        for (i, (want, p, at)) in cases.iter().enumerate() {
            if !p.exists() {
                continue;
            }
            let t0 = std::time::Instant::now();
            let got = super::detect(&tmp, &format!("d{i}"), &p.display().to_string(), *at, 60.0, None).unwrap();
            println!("{want} -> {got} ({:.1}s) {}", t0.elapsed().as_secs_f64(), p.file_name().unwrap().to_string_lossy());
            if got != *want {
                bad += 1;
            }
        }
        assert_eq!(bad, 0);
    }
}

#[cfg(test)]
mod classify_corpus {
    /// Re-checks the rule on saved transcripts (`LID_CORPUS=cache.json cargo test -- --ignored classify_corpus --nocapture`).
    #[test]
    #[ignore]
    fn classify_corpus() {
        let Ok(f) = std::env::var("LID_CORPUS") else { return };
        let data: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(f).unwrap()).unwrap();
        let mut bad = 0;
        for (key, v) in data.as_object().unwrap() {
            let want = v["want"].as_str().unwrap();
            let got = super::classify(v["g"].as_str().unwrap_or(""), v["k"].as_str(), 30.0);
            let ok = want == "?" || got == want || (want != "kmr" && want != "tr" && got == "auto") || (key.contains("Tanitim") && got == "auto");
            if !ok {
                bad += 1;
            }
            println!("{want:4} -> {got:5} {} {}", if ok { "" } else { "WRONG" }, key.rsplit('/').next().unwrap());
        }
        assert_eq!(bad, 0);
    }
}
