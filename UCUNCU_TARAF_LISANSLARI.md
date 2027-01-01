# Üçüncü taraf bileşenler ve lisanslar / Third-party components and licenses

CYBERGAH EDİTÖR'ün kendi kaynak kodu MIT lisanslıdır (`LICENSE`). Program aşağıdaki bileşenleri, modelleri ve içerikleri kullanır. Her biri kendi lisansına ya da sahibinin haklarına tabidir.

The app's own source code is MIT-licensed. The components below keep their own licenses or rights.

## Çıkartmalar / Stickers

| Klasör | Sahibi / Owner | Lisans / License |
|---|---|---|
| `src-tauri/stickers/cybergah/` | CYBERGAH | MIT (bu depo ile / with this repository) |
| `src-tauri/stickers/amedspor/` | **Amedspor kulübü / the Amedspor club** | **MIT kapsamında DEĞİLDİR / NOT covered by the MIT license.** |

AMEDSPOR adı, logosu ve bu çıkartmalardaki görseller sahiplerine aittir ve programda yalnızca taraftar kullanımı içindir. Bu dosyaları başka projelerde kullanmak, değiştirmek ya da satmak için hak sahibinden izin almanız gerekir.

The Amedspor name, logo and the artwork in these stickers belong to their owners. The app includes them for fan use only. Ask the rights holder for permission before reusing, modifying or selling them.

Android uygulamasında yer almaz / not included in the Android app.

## Yapay zekâ modelleri / AI models

Modeller programla birlikte gelmez; yalnızca siz istediğinizde indirilir. İndirilen her dosyanın SHA-256 değeri denetlenir.
Models are not bundled. They are downloaded only on demand, and each file's SHA-256 is checked.

| Model | Kaynak / Source | Lisans / License |
|---|---|---|
| Whisper large-v3-turbo (ggml q5_0) | OpenAI · ggerganov/whisper.cpp | MIT |
| Kurmancî Whisper large (ggml q5_0) | samil24/whisper-large-kurmanji-v1 | Apache-2.0 |
| NLLB-200 distilled 600M (ONNX, çevrimdışı çeviri / offline translation) | Meta · facebook/nllb-200-distilled-600M | **CC-BY-NC-4.0: yalnızca ticari olmayan kullanım / non-commercial use only** |
| UVR-MDX-NET Inst HQ 3 (vokal ayırma / vocal separation) | Ultimate Vocal Remover · TRvlvr/model_repo | MIT (UVR) |

Dönüştürülmüş kopyalar / converted copies: https://huggingface.co/Seyfipolat/med-live-translate-modeller

## Kurulumla gelen programlar / Bundled binaries

| Bileşen | Lisans / License | Not |
|---|---|---|
| FFmpeg ve FFprobe 9.0.1, Windows (gyan.dev "full" derlemesi) | **GPL v3** | Ayrı programlar olarak `ffmpeg/` klasöründe dağıtılır. Lisans metni ve kaynak bağlantısı da aynı klasördedir. Kaynak: https://github.com/FFmpeg/FFmpeg · derleme: https://www.gyan.dev/ffmpeg/builds/ |
| FFmpeg ve FFprobe 9.0.1, macOS ve Linux (`scripts/build-ffmpeg-desktop.sh` ile kaynaktan derlenir) | **GPL v3** | İçindeki kütüphaneler: x264 (GPL v2+), libvpx (BSD), LAME (LGPL v2), Opus (BSD), Vorbis (BSD), libwebp (BSD), whisper.cpp / ggml (MIT), nv-codec-headers (MIT, yalnızca Linux). Kaynak: https://ffmpeg.org/releases/ffmpeg-9.0.1.tar.xz |
| FFmpeg ve FFprobe 9.0.1, Android (`scripts/build-ffmpeg-android.sh` ile kaynaktan derlenir) | **GPL v3** | Ayrı programlar olarak APK / AAB içinde gelir. İçindeki kütüphaneler: x264 (GPL v2+), libvpx (BSD), LAME (LGPL v2), Opus, Ogg ve Vorbis (BSD). Lisans metni uygulamada: Hakkında › Lisanslar. Kaynak: https://ffmpeg.org/releases/ffmpeg-9.0.1.tar.xz |
| GStreamer eklentileri (yalnızca Linux AppImage) | LGPL v2.1+ | WebKitGTK'nin video oynatması için AppImage içinde gelir |
| ONNX Runtime | MIT | çeviri ve vokal ayırma |
| DirectML (`DirectML.dll`) | Microsoft DirectML lisansı (yeniden dağıtılabilir) | ekran kartı hızlandırma |
| Microsoft Visual C++ çalışma zamanı (`msvcp140*.dll`, `vcruntime140*.dll`) | Microsoft Visual C++ Redistributable lisansı (yeniden dağıtılabilir) | |
| Microsoft Edge WebView2 (önyükleyici) | Microsoft yazılım lisansı | |

## Yazı tipleri / Fonts

`public/fonts/` klasöründeki 23 yazı tipi ailesi **SIL Open Font License 1.1** ile lisanslıdır (all are OFL-1.1). Her ailenin lisans metni `public/fonts/licenses/` klasöründedir.

Abril Fatface, Anton, Archivo Black, Atomic Age, Bangers, Bebas Neue, Black Ops One, Bungee Hairline, Caveat Brush, DM Serif Display, Google Sans Code, Hammersmith One, Hanken Grotesk, Inter, Lobster, Montserrat, Pacifico, Pixelify Sans, Rubik Scribble, Secular One, Shadows Into Light Two, Space Grotesk, Staatliches.

## Kütüphaneler / Libraries

| Bileşen | Lisans / License |
|---|---|
| Tauri 2 ve eklentileri (dialog, updater, process, fs) | MIT / Apache-2.0 |
| React, React DOM, Zustand, lottie-web | MIT |
| Rust crate'leri (`src-tauri/Cargo.lock`): serde, ureq, sha2, realfft, ort, tokenizers, … | MIT / Apache-2.0 (her paketin kendi lisansı / each crate's own) |
| Vite, TypeScript (geliştirme / development) | MIT / Apache-2.0 |

## Çevrimiçi hizmetler / Online services

| Hizmet | Ne için / Purpose |
|---|---|
| GitHub (bu depo / this repository) | güncelleme denetimi ve indirme / update check and download |
| Hugging Face, GitHub | model indirme (yalnızca istendiğinde) / model downloads (on demand) |
