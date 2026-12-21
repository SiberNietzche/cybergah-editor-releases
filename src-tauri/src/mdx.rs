//! Vocal / instrumental separation with an MDX-Net ONNX model (UVR "Inst HQ 3").
//!
//! Runs inside the app on any Windows PC: ONNX Runtime with DirectML uses the
//! graphics card whatever its maker (NVIDIA, AMD, Intel); without a usable GPU it
//! runs on the processor. No Python.
//!
//! The model maps the spectrogram of a 6 s stereo chunk to the spectrogram of its
//! instrumental part. Chunks overlap by half and are cross-faded with a Hann
//! window; vocals = mix − instrumental. The STFT here matches `torch.stft`
//! (periodic Hann, centre + reflect padding), which is what the model was trained on.

use crate::error::{AppError, AppResult};
use ort::execution_providers::CPUExecutionProvider;
#[cfg(windows)]
use ort::execution_providers::DirectMLExecutionProvider;
use ort::session::Session;
use ort::value::Tensor;
use realfft::num_complex::Complex;
use realfft::RealFftPlanner;
use std::path::Path;

pub const N_FFT: usize = 6144;
pub const HOP: usize = 1024;
pub const DIM_F: usize = 3072;
pub const DIM_T: usize = 256;
pub const CHUNK: usize = HOP * (DIM_T - 1);
const TRIM: usize = N_FFT / 2;
const GEN: usize = CHUNK - 2 * TRIM;
/// Level correction the model was published with.
const COMPENSATE: f32 = 1.022;

/// Which processor ran the model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Device {
    Gpu,
    Cpu,
}

pub struct Separator {
    session: Session,
    pub device: Device,
    stft: Stft,
}

fn ort_err(e: impl std::fmt::Display) -> AppError {
    AppError::Other(format!("ONNX Runtime: {e}"))
}

impl Separator {
    /// Loads the model, on the GPU (DirectML) when possible.
    pub fn new(model: &Path, allow_gpu: bool) -> AppResult<Self> {
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
        let cpu = || -> AppResult<Session> {
            Session::builder()
                .and_then(|b| b.with_intra_threads(threads))
                .and_then(|b| b.with_execution_providers([CPUExecutionProvider::default().build()]))
                .and_then(|b| b.commit_from_file(model))
                .map_err(ort_err)
        };
        #[cfg(not(windows))]
        let _ = allow_gpu;
        #[cfg(windows)]
        if allow_gpu {
            let gpu = Session::builder()
                // DirectML needs these two off.
                .and_then(|b| b.with_memory_pattern(false))
                .and_then(|b| b.with_parallel_execution(false))
                .and_then(|b| b.with_execution_providers([DirectMLExecutionProvider::default().build().error_on_failure()]))
                .and_then(|b| b.commit_from_file(model));
            if let Ok(session) = gpu {
                return Ok(Self { session, device: Device::Gpu, stft: Stft::new() });
            }
        }
        Ok(Self { session: cpu()?, device: Device::Cpu, stft: Stft::new() })
    }

    /// Instrumental part of one chunk (`[L..., R...]`, CHUNK samples each).
    fn run_chunk(&mut self, l: &[f32], r: &[f32]) -> AppResult<(Vec<f32>, Vec<f32>)> {
        let mut spec = vec![0f32; 4 * DIM_F * DIM_T];
        self.stft.forward(l, &mut spec[..2 * DIM_F * DIM_T]);
        self.stft.forward(r, &mut spec[2 * DIM_F * DIM_T..]);
        // The lowest bins are zeroed, as in the reference implementation.
        for ch in 0..4 {
            for f in 0..3 {
                let o = (ch * DIM_F + f) * DIM_T;
                spec[o..o + DIM_T].fill(0.0);
            }
        }
        let input = Tensor::from_array(([1usize, 4, DIM_F, DIM_T], spec.into_boxed_slice())).map_err(ort_err)?;
        let outputs = self.session.run(ort::inputs!["input" => input].map_err(ort_err)?).map_err(ort_err)?;
        let (_, out) = outputs["output"].try_extract_raw_tensor::<f32>().map_err(ort_err)?;
        let half = 2 * DIM_F * DIM_T;
        Ok((self.stft.inverse(&out[..half]), self.stft.inverse(&out[half..2 * half])))
    }

    /// Separates planar stereo audio in one go (reference for the streaming form).
    #[cfg(test)]
    pub fn instrumental(&mut self, l: &[f32], r: &[f32], mut progress: impl FnMut(f64) -> bool) -> AppResult<(Vec<f32>, Vec<f32>)> {
        let len = l.len();
        let pad = GEN + TRIM - (len % GEN);
        let total = TRIM + len + pad;
        let padded = |x: &[f32]| {
            let mut v = vec![0f32; total];
            v[TRIM..TRIM + len].copy_from_slice(x);
            v
        };
        let (ml, mr) = (padded(l), padded(r));
        let (mut rl, mut rr) = (vec![0f32; total], vec![0f32; total]);
        let mut div = vec![0f32; total];
        let win = hann_symmetric(CHUNK);
        let step = CHUNK / 2;
        let chunks = total.div_ceil(step).max(1);
        let mut i = 0;
        let mut done = 0;
        loop {
            let n = (total - i).min(CHUNK);
            let mut cl = vec![0f32; CHUNK];
            let mut cr = vec![0f32; CHUNK];
            cl[..n].copy_from_slice(&ml[i..i + n]);
            cr[..n].copy_from_slice(&mr[i..i + n]);
            let (ol, or) = self.run_chunk(&cl, &cr)?;
            for k in 0..n {
                rl[i + k] += ol[k] * win[k];
                rr[i + k] += or[k] * win[k];
                div[i + k] += win[k];
            }
            done += 1;
            if !progress((done as f64 / chunks as f64).min(1.0)) {
                return Err(AppError::Other("cancelled".into()));
            }
            if i + CHUNK >= total {
                break;
            }
            i += step;
        }
        let out = |x: &[f32]| (0..len).map(|k| x[TRIM + k] / div[TRIM + k].max(1e-8) * COMPENSATE).collect::<Vec<f32>>();
        Ok((out(&rl), out(&rr)))
    }
}

impl Separator {
    /// Streaming form of [`Separator::instrumental`] with the same result, in
    /// constant memory. `read` fills planar buffers and returns how many samples it
    /// wrote (0 = end). `write` receives finished (mix, instrumental) blocks in order.
    /// `progress` gets the number of input samples consumed; false cancels.
    pub fn instrumental_stream(
        &mut self,
        mut read: impl FnMut(&mut [f32], &mut [f32]) -> AppResult<usize>,
        mut write: impl FnMut(&[f32], &[f32], &[f32], &[f32]) -> AppResult<()>,
        mut progress: impl FnMut(u64) -> bool,
    ) -> AppResult<()> {
        // Everything below is in padded coordinates (TRIM zeros before sample 0).
        // `base` = padded position of index 0 of the buffers.
        let mut base = 0usize;
        let (mut il, mut ir) = (vec![0f32; TRIM], vec![0f32; TRIM]);
        let (mut al, mut ar, mut div): (Vec<f32>, Vec<f32>, Vec<f32>) = (vec![0.0; TRIM], vec![0.0; TRIM], vec![0.0; TRIM]);
        let win = hann_symmetric(CHUNK);
        let step = CHUNK / 2;
        let mut len = 0usize; // input samples read
        let mut total: Option<usize> = None; // padded length, known at the end
        let mut emitted = TRIM; // next padded position to hand to `write`
        let mut s = 0usize; // chunk start
        let (mut rl, mut rr) = (vec![0f32; 65536], vec![0f32; 65536]);
        loop {
            // Read until the buffers reach s + CHUNK or the input ends.
            while total.is_none() && base + il.len() < s + CHUNK {
                let n = read(&mut rl, &mut rr)?;
                if n == 0 {
                    let t = TRIM + len + (GEN + TRIM - (len % GEN));
                    total = Some(t);
                    let need = t.saturating_sub(base + il.len());
                    il.resize(il.len() + need, 0.0);
                    ir.resize(ir.len() + need, 0.0);
                    break;
                }
                il.extend_from_slice(&rl[..n]);
                ir.extend_from_slice(&rr[..n]);
                len += n;
                if !progress(len as u64) {
                    return Err(AppError::Other("cancelled".into()));
                }
            }
            let end = total.map_or(s + CHUNK, |t| (s + CHUNK).min(t));
            let n = end - s;
            let mut cl = vec![0f32; CHUNK];
            let mut cr = vec![0f32; CHUNK];
            cl[..n].copy_from_slice(&il[s - base..end - base]);
            cr[..n].copy_from_slice(&ir[s - base..end - base]);
            let (ol, or) = self.run_chunk(&cl, &cr)?;
            let need = end - base;
            if al.len() < need {
                al.resize(need, 0.0);
                ar.resize(need, 0.0);
                div.resize(need, 0.0);
            }
            for k in 0..n {
                al[s - base + k] += ol[k] * win[k];
                ar[s - base + k] += or[k] * win[k];
                div[s - base + k] += win[k];
            }
            let last = total.is_some_and(|t| s + CHUNK >= t);
            // Positions before the next chunk start are final.
            let fin = if last { TRIM + len } else { (s + step).min(TRIM + len.max(0)) };
            if fin > emitted {
                let (a, b) = (emitted - base, fin - base);
                let k = |x: &[f32]| (a..b).map(|j| x[j] / div[j].max(1e-8) * COMPENSATE).collect::<Vec<f32>>();
                write(&il[a..b], &ir[a..b], &k(&al), &k(&ar))?;
                emitted = fin;
            }
            if last {
                return Ok(());
            }
            s += step;
            // Drop what is no longer needed (before both the next chunk and `emitted`).
            let keep = s.min(emitted);
            if keep - base > 4 * CHUNK {
                let d = keep - base;
                for v in [&mut il, &mut ir, &mut al, &mut ar, &mut div] {
                    v.drain(..d.min(v.len()));
                }
                base = keep;
            }
        }
    }
}

/// `np.hanning(n)`.
fn hann_symmetric(n: usize) -> Vec<f32> {
    (0..n).map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / (n - 1) as f64).cos()) as f32).collect()
}

struct Stft {
    fwd: std::sync::Arc<dyn realfft::RealToComplex<f32>>,
    inv: std::sync::Arc<dyn realfft::ComplexToReal<f32>>,
    /// Periodic Hann (torch.hann_window).
    win: Vec<f32>,
    /// Σ window² of the overlap-add, for the inverse.
    norm: Vec<f32>,
}

impl Stft {
    fn new() -> Self {
        let mut p = RealFftPlanner::<f32>::new();
        let win: Vec<f32> = (0..N_FFT).map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / N_FFT as f64).cos()) as f32).collect();
        let mut norm = vec![0f32; N_FFT + HOP * (DIM_T - 1)];
        for t in 0..DIM_T {
            for k in 0..N_FFT {
                norm[t * HOP + k] += win[k] * win[k];
            }
        }
        Self { fwd: p.plan_fft_forward(N_FFT), inv: p.plan_fft_inverse(N_FFT), win, norm }
    }

    /// One channel (CHUNK samples) → [real (DIM_F×DIM_T), imag (DIM_F×DIM_T)].
    fn forward(&self, x: &[f32], out: &mut [f32]) {
        let h = N_FFT / 2;
        // Centre with reflect padding.
        let at = |i: isize| -> f32 {
            let n = x.len() as isize;
            let j = if i < 0 { -i } else if i >= n { 2 * (n - 1) - i } else { i };
            x[j.clamp(0, n - 1) as usize]
        };
        let mut frame = vec![0f32; N_FFT];
        let mut spec = vec![Complex::new(0f32, 0f32); N_FFT / 2 + 1];
        for t in 0..DIM_T {
            for k in 0..N_FFT {
                frame[k] = at((t * HOP + k) as isize - h as isize) * self.win[k];
            }
            self.fwd.process(&mut frame, &mut spec).expect("fft");
            for f in 0..DIM_F {
                out[f * DIM_T + t] = spec[f].re;
                out[(DIM_F + f) * DIM_T + t] = spec[f].im;
            }
        }
    }

    /// [real, imag] (DIM_F×DIM_T each) → CHUNK samples.
    fn inverse(&self, s: &[f32]) -> Vec<f32> {
        let mut y = vec![0f32; self.norm.len()];
        let mut spec = vec![Complex::new(0f32, 0f32); N_FFT / 2 + 1];
        let mut frame = vec![0f32; N_FFT];
        let scale = 1.0 / N_FFT as f32;
        for t in 0..DIM_T {
            for (f, c) in spec.iter_mut().enumerate() {
                *c = if f < DIM_F { Complex::new(s[f * DIM_T + t], s[(DIM_F + f) * DIM_T + t]) } else { Complex::new(0.0, 0.0) };
            }
            // A real signal has no imaginary part at DC / Nyquist.
            spec[0].im = 0.0;
            spec[N_FFT / 2].im = 0.0;
            self.inv.process(&mut spec, &mut frame).expect("ifft");
            for k in 0..N_FFT {
                y[t * HOP + k] += frame[k] * scale * self.win[k];
            }
        }
        let h = N_FFT / 2;
        (0..CHUNK).map(|k| y[h + k] / self.norm[h + k].max(1e-8)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// STFT → inverse STFT gives the signal back.
    #[test]
    fn stft_round_trip() {
        let s = Stft::new();
        let x: Vec<f32> = (0..CHUNK).map(|i| ((i as f32) * 0.013).sin() * 0.5 + ((i as f32) * 0.0007).cos() * 0.2).collect();
        let mut spec = vec![0f32; 2 * DIM_F * DIM_T];
        s.forward(&x, &mut spec);
        let y = s.inverse(&spec);
        // Bins above DIM_F are dropped (> 11 kHz), the test signal has none.
        let err = x.iter().zip(&y).skip(N_FFT).take(CHUNK - 2 * N_FFT).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
        assert!(err < 1e-3, "{err}");
    }

    /// Real model on a real song (`cargo test -- --ignored mdx_e2e`), with
    /// MDX_MODEL, MDX_IN (raw f32le stereo 44.1 kHz) and MDX_REF (numpy reference output).
    #[test]
    #[ignore]
    fn mdx_e2e() {
        let (Ok(model), Ok(inp)) = (std::env::var("MDX_MODEL"), std::env::var("MDX_IN")) else { return };
        let raw: Vec<f32> = std::fs::read(&inp).unwrap().chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
        let l: Vec<f32> = raw.iter().step_by(2).copied().collect();
        let r: Vec<f32> = raw.iter().skip(1).step_by(2).copied().collect();
        for gpu in [true, false] {
            let t0 = std::time::Instant::now();
            let mut sep = Separator::new(Path::new(&model), gpu).unwrap();
            let (il, ir) = sep.instrumental(&l, &r, |_| true).unwrap();
            println!("{:?}: {:.1}s", sep.device, t0.elapsed().as_secs_f64());
            // The streaming form gives the same samples (odd read sizes on purpose).
            let mut pos = 0;
            let (mut sl, mut sr) = (Vec::new(), Vec::new());
            sep.instrumental_stream(
                |a, b| {
                    let n = (l.len() - pos).min(a.len()).min(77_777);
                    a[..n].copy_from_slice(&l[pos..pos + n]);
                    b[..n].copy_from_slice(&r[pos..pos + n]);
                    pos += n;
                    Ok(n)
                },
                |_, _, a, b| {
                    sl.extend_from_slice(a);
                    sr.extend_from_slice(b);
                    Ok(())
                },
                |_| true,
            )
            .unwrap();
            assert_eq!(sl.len(), il.len());
            let md = sl.iter().zip(&il).chain(sr.iter().zip(&ir)).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
            assert!(md < 1e-4, "stream differs by {md}");
            if let Ok(rf) = std::env::var("MDX_REF") {
                let reference: Vec<f32> = std::fs::read(rf).unwrap().chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).step_by(2).collect();
                let e: f64 = il.iter().zip(&reference).map(|(a, b)| ((a - b) as f64).powi(2)).sum::<f64>();
                let s: f64 = reference.iter().map(|b| (*b as f64).powi(2)).sum::<f64>();
                let db = 10.0 * (e / s).log10();
                println!("difference to reference: {db:.1} dB");
                assert!(db < -30.0);
            }
        }
    }
}
