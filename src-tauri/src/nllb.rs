//! Offline translation with NLLB-200 (distilled 600M) as ONNX, inside the app.
//!
//! Replaces the old Python + CTranslate2 helper: ONNX Runtime (already used for
//! vocal separation) runs a quantised encoder and a merged decoder with a key /
//! value cache; the tokenizer is the Rust `tokenizers` crate. Decoding mirrors
//! what the Python helper did: beam search of 2, no repeated 4-grams and an
//! output length cap, which together stop the loops NLLB can fall into.

use crate::error::{AppError, AppResult};
use ort::execution_providers::CPUExecutionProvider;
use ort::session::{Session, SessionInputValue};
use ort::value::Tensor;
use std::borrow::Cow;
use std::path::Path;
use tokenizers::Tokenizer;

pub const ENCODER: &str = "encoder_model_quantized.onnx";
/// The Xenova export with the output layer (256k-word vocabulary) turned into one
/// int8 `DynamicQuantizeMatMul`: the stock file turns that 1 GB weight back into
/// floats on every decoding step, which made each step ~6x slower.
pub const DECODER: &str = "decoder_model_merged_int8.onnx";
pub const TOKENIZER: &str = "tokenizer.json";

const BEAM: usize = 2;
const NO_REPEAT_NGRAM: usize = 4;
const LAYERS: usize = 12;
const HEADS: usize = 16;
const HEAD_DIM: usize = 64;

fn ort_err(e: impl std::fmt::Display) -> AppError {
    AppError::Other(format!("ONNX Runtime: {e}"))
}

/// Folder name of the model inside a models folder.
pub const DIR: &str = "nllb-600M-onnx";

/// True when `dir` holds a complete model.
pub fn is_model_dir(dir: &Path) -> bool {
    [ENCODER, DECODER, TOKENIZER].iter().all(|f| dir.join(f).is_file())
}

pub struct Translator {
    encoder: Session,
    decoder: Session,
    tok: Tokenizer,
    eos: i64,
}

/// Key / value cache of one decoder layer, `[beams, HEADS, len, HEAD_DIM]` each.
struct Kv {
    key: Vec<f32>,
    value: Vec<f32>,
    len: usize,
}

impl Translator {
    pub fn load(dir: &Path) -> AppResult<Self> {
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
        let threads = (threads / 2).max(2);
        let open = |f: &str| -> AppResult<Session> {
            Session::builder()
                .and_then(|b| b.with_optimization_level(ort::session::builder::GraphOptimizationLevel::Level3))
                .and_then(|b| b.with_intra_threads(threads))
                .and_then(|b| b.with_execution_providers([CPUExecutionProvider::default().build()]))
                .and_then(|b| b.commit_from_file(dir.join(f)))
                .map_err(ort_err)
        };
        let tok = Tokenizer::from_file(dir.join(TOKENIZER)).map_err(|e| AppError::Other(format!("tokenizer: {e}")))?;
        let eos = tok.token_to_id("</s>").ok_or_else(|| AppError::Other("tokenizer has no </s>".into()))? as i64;
        Ok(Self { encoder: open(ENCODER)?, decoder: open(DECODER)?, tok, eos })
    }

    fn lang_id(&self, code: &str) -> AppResult<i64> {
        self.tok.token_to_id(code).map(|i| i as i64).ok_or_else(|| AppError::Other(format!("unknown language: {code}")))
    }

    /// Translates each text; `src` / `tgt` are NLLB codes such as "tur_Latn".
    pub fn translate(&mut self, texts: &[String], src: &str, tgt: &str, mut progress: impl FnMut(usize)) -> AppResult<Vec<String>> {
        let (src, tgt) = (self.lang_id(src)?, self.lang_id(tgt)?);
        let mut out = Vec::with_capacity(texts.len());
        for (i, text) in texts.iter().enumerate() {
            let mut pieces = Vec::new();
            for sentence in split_sentences(text) {
                let s = self.sentence(sentence, src, tgt)?;
                if !s.is_empty() {
                    pieces.push(s);
                }
            }
            out.push(pieces.join(" "));
            progress(i + 1);
        }
        Ok(out)
    }

    fn sentence(&mut self, text: &str, src: i64, tgt: i64) -> AppResult<String> {
        let enc = self.tok.encode(text, false).map_err(|e| AppError::Other(format!("tokenizer: {e}")))?;
        let body: Vec<i64> = enc.get_ids().iter().map(|&i| i as i64).collect();
        if body.is_empty() {
            return Ok(String::new());
        }
        let max_new = (body.len() * 2 + 10).min(256);
        let mut ids = Vec::with_capacity(body.len() + 2);
        ids.push(src);
        ids.extend_from_slice(&body);
        ids.push(self.eos);
        let n = ids.len();

        // Encoder, once; its output is repeated for every beam.
        let input = Tensor::from_array(([1usize, n], ids.into_boxed_slice())).map_err(ort_err)?;
        let mask = Tensor::from_array(([1usize, n], vec![1i64; n].into_boxed_slice())).map_err(ort_err)?;
        let hidden: Vec<f32> = {
            let o = self.encoder.run(ort::inputs!["input_ids" => input, "attention_mask" => mask].map_err(ort_err)?).map_err(ort_err)?;
            let (_, h) = o["last_hidden_state"].try_extract_raw_tensor::<f32>().map_err(ort_err)?;
            h.to_vec()
        };
        let dim = hidden.len() / n;
        let hidden: Vec<f32> = (0..BEAM).flat_map(|_| hidden.iter().copied()).collect();
        let enc_mask = vec![1i64; BEAM * n];

        // Every beam starts with </s> + target language; only the first is live.
        let prefix = [self.eos, tgt];
        let mut beams: Vec<Vec<i64>> = vec![prefix.to_vec(); BEAM];
        let mut scores = vec![0f32; BEAM];
        scores[1..].fill(f32::NEG_INFINITY);
        let mut dec_kv: Vec<Kv> = Vec::new();
        let mut enc_kv: Vec<Kv> = Vec::new();
        let mut finished: Vec<(Vec<i64>, f32)> = Vec::new();

        for step in 0..max_new {
            let first = step == 0;
            let step_ids: Vec<i64> = if first { beams.iter().flat_map(|b| b.iter().copied()).collect() } else { beams.iter().map(|b| *b.last().unwrap()).collect() };
            let seq = if first { prefix.len() } else { 1 };

            let mut inputs: Vec<(Cow<'static, str>, SessionInputValue)> = Vec::with_capacity(4 + 4 * LAYERS);
            let push = |inputs: &mut Vec<(Cow<'static, str>, SessionInputValue)>, name: String, shape: [usize; 4], data: Vec<f32>| -> AppResult<()> {
                inputs.push((name.into(), Tensor::from_array((shape, data.into_boxed_slice())).map_err(ort_err)?.into()));
                Ok(())
            };
            inputs.push(("input_ids".into(), Tensor::from_array(([BEAM, seq], step_ids.into_boxed_slice())).map_err(ort_err)?.into()));
            inputs.push(("encoder_attention_mask".into(), Tensor::from_array(([BEAM, n], enc_mask.clone().into_boxed_slice())).map_err(ort_err)?.into()));
            inputs.push(("encoder_hidden_states".into(), Tensor::from_array(([BEAM, n, dim], hidden.clone().into_boxed_slice())).map_err(ort_err)?.into()));
            // On the first step the model ignores the cache (`use_cache_branch` is
            // false), but ONNX Runtime still wants non-empty tensors there.
            let dummy = || Kv { key: vec![0.0; BEAM * HEADS * HEAD_DIM], value: vec![0.0; BEAM * HEADS * HEAD_DIM], len: 1 };
            for l in 0..LAYERS {
                let d = if first { dummy() } else { Kv { key: dec_kv[l].key.clone(), value: dec_kv[l].value.clone(), len: dec_kv[l].len } };
                let e = enc_kv.get(l).map(|e| Kv { key: e.key.clone(), value: e.value.clone(), len: e.len }).unwrap_or_else(dummy);
                push(&mut inputs, format!("past_key_values.{l}.decoder.key"), [BEAM, HEADS, d.len, HEAD_DIM], d.key)?;
                push(&mut inputs, format!("past_key_values.{l}.decoder.value"), [BEAM, HEADS, d.len, HEAD_DIM], d.value)?;
                push(&mut inputs, format!("past_key_values.{l}.encoder.key"), [BEAM, HEADS, e.len, HEAD_DIM], e.key)?;
                push(&mut inputs, format!("past_key_values.{l}.encoder.value"), [BEAM, HEADS, e.len, HEAD_DIM], e.value)?;
            }
            inputs.push(("use_cache_branch".into(), Tensor::from_array(([1usize], vec![!first].into_boxed_slice())).map_err(ort_err)?.into()));

            let o = self.decoder.run(inputs).map_err(ort_err)?;
            let (shape, logits) = o["logits"].try_extract_raw_tensor::<f32>().map_err(ort_err)?;
            let vocab = *shape.last().unwrap() as usize;
            let mut new_dec = Vec::with_capacity(LAYERS);
            for l in 0..LAYERS {
                let get = |k: &str| -> AppResult<(usize, Vec<f32>)> {
                    let (s, v) = o[format!("present.{l}.{k}").as_str()].try_extract_raw_tensor::<f32>().map_err(ort_err)?;
                    Ok((s[2] as usize, v.to_vec()))
                };
                let (len, key) = get("decoder.key")?;
                let (_, value) = get("decoder.value")?;
                new_dec.push(Kv { key, value, len });
                if first {
                    let (len, key) = get("encoder.key")?;
                    let (_, value) = get("encoder.value")?;
                    enc_kv.push(Kv { key, value, len });
                }
            }

            // Best continuations of every live beam.
            let mut cands: Vec<(f32, usize, i64)> = Vec::new();
            for b in 0..BEAM {
                if scores[b] == f32::NEG_INFINITY {
                    continue;
                }
                let row = &logits[(b * seq + seq - 1) * vocab..(b * seq + seq) * vocab];
                let mut lp = log_softmax(row);
                for t in banned(&beams[b]) {
                    lp[t as usize] = f32::NEG_INFINITY;
                }
                for (t, p) in top_k(&lp, 2 * BEAM) {
                    cands.push((scores[b] + p, b, t as i64));
                }
            }
            cands.sort_by(|a, b| b.0.total_cmp(&a.0));

            let mut next: Vec<(usize, Vec<i64>, f32)> = Vec::with_capacity(BEAM);
            for (score, b, t) in cands {
                if t == self.eos {
                    let gen = beams[b].len() - prefix.len() + 1;
                    finished.push((beams[b].clone(), score / gen as f32));
                } else if next.len() < BEAM {
                    let mut seq = beams[b].clone();
                    seq.push(t);
                    next.push((b, seq, score));
                }
                if next.len() == BEAM && finished.len() >= BEAM {
                    break;
                }
            }
            if finished.len() >= BEAM || next.is_empty() {
                break;
            }
            while next.len() < BEAM {
                let (b, s, _) = next[0].clone();
                next.push((b, s, f32::NEG_INFINITY));
            }
            // Reorder the decoder cache to follow the surviving beams.
            let origin: Vec<usize> = next.iter().map(|n| n.0).collect();
            dec_kv = new_dec.into_iter().map(|kv| reorder(kv, &origin)).collect();
            beams = next.iter().map(|n| n.1.clone()).collect();
            scores = next.iter().map(|n| n.2).collect();
            if step + 1 == max_new {
                for (b, s) in beams.iter().zip(&scores) {
                    if *s > f32::NEG_INFINITY {
                        finished.push((b.clone(), s / (b.len() - prefix.len()) as f32));
                    }
                }
            }
        }

        let best = finished.into_iter().max_by(|a, b| a.1.total_cmp(&b.1)).map(|f| f.0).unwrap_or_default();
        let ids: Vec<u32> = best.iter().skip(prefix.len()).map(|&i| i as u32).collect();
        let s = self.tok.decode(&ids, true).map_err(|e| AppError::Other(format!("tokenizer: {e}")))?;
        Ok(s.trim().to_string())
    }
}

/// Cache rows of the beams in `origin` order.
fn reorder(kv: Kv, origin: &[usize]) -> Kv {
    let row = kv.key.len() / BEAM;
    let pick = |v: &[f32]| origin.iter().flat_map(|&b| v[b * row..(b + 1) * row].iter().copied()).collect();
    Kv { key: pick(&kv.key), value: pick(&kv.value), len: kv.len }
}

fn log_softmax(row: &[f32]) -> Vec<f32> {
    let max = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let sum: f32 = row.iter().map(|&x| (x - max).exp()).sum();
    let lse = max + sum.ln();
    row.iter().map(|&x| x - lse).collect()
}

fn top_k(v: &[f32], k: usize) -> Vec<(usize, f32)> {
    let mut best: Vec<(usize, f32)> = Vec::with_capacity(k + 1);
    for (i, &x) in v.iter().enumerate() {
        if best.len() < k || x > best[best.len() - 1].1 {
            let at = best.iter().position(|b| x > b.1).unwrap_or(best.len());
            best.insert(at, (i, x));
            best.truncate(k);
        }
    }
    best
}

/// Tokens that would repeat a 4-gram already in `seq`.
fn banned(seq: &[i64]) -> Vec<i64> {
    let n = NO_REPEAT_NGRAM;
    if seq.len() + 1 < n {
        return Vec::new();
    }
    let tail = &seq[seq.len() + 1 - n..];
    seq.windows(n).filter(|w| &w[..n - 1] == tail).map(|w| w[n - 1]).collect()
}

/// Splits after . ! ? … followed by whitespace (as the Python helper did).
fn split_sentences(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut prev_end = false;
    for (i, c) in text.char_indices() {
        if c.is_whitespace() && prev_end {
            let s = text[start..i].trim();
            if !s.is_empty() {
                out.push(s);
            }
            start = i;
        }
        prev_end = matches!(c, '.' | '!' | '?' | '…');
    }
    let s = text[start..].trim();
    if !s.is_empty() {
        out.push(s);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_sentences() {
        assert_eq!(split_sentences("Merhaba. Nasılsın? İyi…  Tamam"), vec!["Merhaba.", "Nasılsın?", "İyi…", "Tamam"]);
        assert_eq!(split_sentences("  3.5 kilo  "), vec!["3.5 kilo"]);
        assert!(split_sentences("   ").is_empty());
    }

    #[test]
    fn bans_repeated_ngrams() {
        assert_eq!(banned(&[1, 2, 3, 4, 1, 2, 3]), vec![4]);
        assert!(banned(&[1, 2, 3]).is_empty());
    }

    #[test]
    fn picks_top_k() {
        assert_eq!(top_k(&[0.1, 0.9, 0.5, 0.7], 2), vec![(1, 0.9), (3, 0.7)]);
    }

    /// Real translation with the downloaded model (`cargo test --release -- --ignored nllb_e2e --nocapture`).
    #[test]
    #[ignore]
    fn nllb_e2e() {
        let Some(dir) = std::env::var("NLLB_DIR").ok().map(std::path::PathBuf::from).or_else(|| {
            std::env::var("APPDATA").ok().map(|a| std::path::PathBuf::from(a).join("studio.kurgu.app").join("models").join(DIR))
        }) else {
            return;
        };
        let t0 = std::time::Instant::now();
        let mut t = Translator::load(&dir).unwrap();
        println!("load {:?}", t0.elapsed());
        let texts = vec![
            "Merhaba, bugün size yeni programımızı tanıtacağım. Çok kolay kullanılıyor.".to_string(),
            "İlk açılışta program konuşma tanıma bileşenlerini indirir.".to_string(),
        ];
        let t0 = std::time::Instant::now();
        let en = t.translate(&texts, "tur_Latn", "eng_Latn", |_| {}).unwrap();
        let ku = t.translate(&texts, "tur_Latn", "kmr_Latn", |_| {}).unwrap();
        println!("{:?}\nEN {en:?}\nKU {ku:?}", t0.elapsed());
        assert_eq!(en.len(), 2);
        assert!(en[0].to_lowercase().contains("hello") || en[0].to_lowercase().contains("hi"));
        assert!(!ku[0].is_empty());
    }
}
