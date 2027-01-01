<p align="center"><img src="icon.png" width="128" alt="CYBERGAH EDİTÖR"></p>

<h1 align="center">CYBERGAH EDİTÖR</h1>

<p align="center">
Ücretsiz, açık kaynaklı, gizlilik odaklı video düzenleyici<br>
Türkçe · Kurdî (Kurmancî) · English — Windows 10/11 · macOS 11+ · Linux · Android 7+
</p>

> 🇹🇷 Türkçe · [Kurdî (Kurmancî)](#kurdî-kurmancî) · [English](#english)

---

**CYBERGAH EDİTÖR**, videolarınızı tamamen **kendi bilgisayarınızda** düzenleyen bir masaüstü programıdır.
Hiçbir videonuz, sesiniz ya da projeniz bir sunucuya yüklenmez. Hesap yok, reklam yok, kullanım istatistiği yok.

- **Çok kanallı zaman çizelgesi:** video, ses, metin ve çıkartma kanalları. Sürükle-bırak, kırpma, bölme (S), boşluksuz silme, mıknatıslı hizalama, işaretçiler.
- **Gerçek zamanlı önizleme:** katmanları önizleme üzerinde taşıma, ölçekleme, döndürme. Maske, kırpma ve anahtar kareler.
- **Renk ve efektler:** parlaklık, kontrast, doygunluk, ton, hazır görünümler, geçişler, hız rampası ve yakınlaştırma.
- **Metin ve çıkartmalar:** hazır metin şablonları, hareketli metin, 23 yazı tipi, hareketli çıkartmalar ve emojiler.
- **Ses:** dalga formu, ses düzeyi, belirme ve kararma. İsteğe bağlı yapay zekâ ile **vokal / müzik ayırma**.
- **Altyazı:** konuşmayı yazıya döken (Türkçe, English, **Kurmancî**) ve çevrimdışı çeviren otomatik altyazı. SRT, VTT ve ASS içe aktarma; SRT dışa aktarma.
- **Dışa aktarma:** MP4 (H.264/H.265; NVIDIA, Intel, AMD ekran kartıyla hızlandırma), WebM, MOV (ProRes), GIF, MP3, WAV. 480p–4K, dikey ve kare biçimler, sosyal medyada görünen kapak resmi.
- **Proje:** `.kurgu` dosyaları, sınırsız geri al / yinele, otomatik kayıt ve kurtarma.
- Program içinde **30 bölümlük görselli kılavuz**. Türkçe, Kurmancî ve English arayüz.

## İndir

En son sürüm: **[Releases](../../releases/latest)** sayfası.

| Platform | Dosya | Not |
|---|---|---|
| Windows 10/11 (64 bit) | `CYBERGAH-EDITOR_<sürüm>_x64-setup.exe` | FFmpeg kurulumla birlikte gelir. Yapay zekâ modelleri yalnızca istediğinizde iner |
| macOS 11+ (Apple Silicon ve Intel) | `CYBERGAH-EDITOR_<sürüm>_universal.dmg` | Tek dosya iki işlemci türünde de çalışır |
| Linux (64 bit; Ubuntu 22.04+, Debian 12+, Mint 21+) | `CYBERGAH-EDITOR_<sürüm>_amd64.deb` | `sudo apt install ./CYBERGAH-EDITOR_<sürüm>_amd64.deb` |
| Linux (her dağıtım) | `CYBERGAH-EDITOR_<sürüm>_amd64.AppImage` | `chmod +x` ile çalıştırılabilir yapıp açın |
| Android 7.0+ (telefon ve tablet) | `CYBERGAH-EDITOR_<sürüm>_android.apk` | 64 ve 32 bit cihazlar için tek dosya |

Her sürümde **`SHA256SUMS.txt`** bulunur. İndirdiğiniz dosyayı doğrulamak için şu komutu çalıştırın:
`certutil -hashfile CYBERGAH-EDITOR_<sürüm>_x64-setup.exe SHA256` (macOS: `shasum -a 256 <dosya>`, Linux: `sha256sum <dosya>`). Çıkan değer listedekiyle aynı olmalıdır.

### İmzasız dosya uyarısı

Program şu an ücretli bir kod imzalama sertifikasıyla imzalanmadığı için Windows ilk açılışta uyarabilir. Uyarı **"Windows bilgisayarınızı korudu"** diye çıkarsa önce **Ek bilgi**'ye, sonra **Yine de çalıştır**'a tıklayın.

**macOS:** `.dmg` dosyasını açıp uygulamayı **Uygulamalar** klasörüne sürükleyin. Apple'ın ücretli geliştirici imzası olmadığı için ilk açılışta macOS uygulamayı engeller. **Sistem Ayarları → Gizlilik ve Güvenlik** bölümünde en alttaki **Yine de Aç** düğmesine tıklayın. Bunu yalnızca bir kez yapmanız gerekir. Yine açılmazsa Terminal'de şu komutu çalıştırın: `xattr -dr com.apple.quarantine "/Applications/CYBERGAH EDİTÖR.app"`.

**Android:** `.apk` dosyasını telefona indirip açın. Telefon sorarsa tarayıcınıza **bilinmeyen uygulama yükleme** izni verin. Uygulama siyah kalırsa ya da uyarı gösterirse Google Play'den **Android System WebView** ve **Chrome**'u güncelleyin.

Android sürümünün dokunmaya göre hazırlanmış kendi arayüzü ve kılavuzu vardır. Otomatik altyazı, çevrimdışı çeviri, yapay zekâ ile vokal ayırma ve AMEDSPOR çıkartmaları bu sürümde yoktur. Kendini güncellemez: yeni sürümü buradan indirip üzerine kurun.

## Güncellemeler

Program, açıldıktan birkaç saniye sonra bu deponun son sürümüne bakar. Yeni sürüm varsa üstte bir bant çıkar. **Güncelle ve yeniden başlat** düğmesi yeni sürümü indirir ve kurar.

Kaydedilmemiş değişiklikleriniz varsa önce kaydetmeniz istenir. Güncellemeler **dijital olarak imzalıdır**: program, indirilen dosyanın imzasını kendi içindeki açık anahtarla doğrular ve tutmayan bir dosyayı kurmaz.

Otomatik denetimi **Tercihler**'den kapatabilirsiniz. Denetim sırasında GitHub'dan yalnızca sürüm bilgisi okunur.

## Gizlilik

Kısaca, her şey bilgisayarınızda işlenir. Program internete yalnızca şu durumlarda bağlanır:

- siz istediğinizde yapay zekâ modellerini indirmek için,
- güncelleme denetimi için,
- tıkladığınız bağlantıları açmak için.

Ayrıntılar: [GIZLILIK.md](GIZLILIK.md).

## Kaynaktan derleme

| Klasör | İçerik |
|---|---|
| `src/` | Arayüz (React + TypeScript): `engine/` önizleme motoru, `store/` durum ve geri al, `i18n/` diller, `guide/` kılavuz |
| `src-tauri/src/` | Rust çekirdeği: `export.rs` projeyi FFmpeg komutuna çevirir; `media.rs`, `subtitles.rs`, `nllb.rs`, `separate.rs`, `models.rs` |
| `src-tauri/stickers/` | Hareketli çıkartma paketleri |
| `public/` | Yazı tipleri (lisanslarıyla), kılavuz görselleri, logolar |
| `scripts/`, `tools/` | Test, kılavuz görseli ve sürüm yayımlama betikleri |

**Gereksinimler:** Node.js 22, Rust (Windows'ta MSVC), Windows'ta WebView2 (hazır gelir). Linux'ta `libwebkit2gtk-4.1-dev`, `librsvg2-dev`, `patchelf`; macOS'ta Xcode komut satırı araçları.

```
npm ci
npm run app:dev      # geliştirme
npm run app:build    # kurulum dosyası -> src-tauri/target/release/bundle/nsis
```

Kurulum paketine konan ikili dosyalar depoda **yoktur**:

- `src-tauri/ffmpeg-bin/`: `ffmpeg.exe`, `ffprobe.exe` ve FFmpeg lisans dosyaları. Örneğin [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) derlemesi kullanılabilir. Linux ve macOS için `ffmpeg` / `ffprobe` (whisper filtresiyle): `bash scripts/build-ffmpeg-desktop.sh src-tauri/ffmpeg-bin`.
- `src-tauri/ort-bin/`: `DirectML.dll` ve Visual C++ çalışma zamanı DLL'leri.

Geliştirme sırasında FFmpeg'i PATH'te ya da `KURGU_FFMPEG_DIR` ortam değişkeninde gösterilen klasörde arar.

Güncelleme imza anahtarı depoda yoktur. Kendi derlemeniz için `npx tauri signer generate` ile yeni bir anahtar oluşturun ve `tauri.conf.json` içindeki `pubkey` değerini değiştirin. İmzasız derleme yapacaksanız `createUpdaterArtifacts` ayarını kapatın.

Testler: `cd src-tauri && cargo test --release --lib`. Gerçek FFmpeg ile uçtan uca testler için `-- --ignored` ekleyin.

**Android:** kaynak kodu [`android`](../../tree/android) dalındadır. Önce WSL'de `scripts/build-ffmpeg-android.sh`, sonra Git Bash'te `scripts/build-android.sh` çalıştırılır (Android SDK, NDK ve kendi imza anahtarınız gerekir).

## Lisans

Kaynak kod **MIT** lisanslıdır: [LICENSE](LICENSE).

FFmpeg, yazı tipleri, yapay zekâ modelleri ve **AMEDSPOR çıkartmaları** kendi lisanslarını ya da haklarını taşır: [UCUNCU_TARAF_LISANSLARI.md](UCUNCU_TARAF_LISANSLARI.md). Çevrimdışı çeviri modeli (NLLB-200) yalnızca **ticari olmayan** kullanım içindir.

## İletişim

Program ile ilgili iletişim için X'te **[@seyfi_polat21](https://x.com/seyfi_polat21)** hesabından bize ulaşabilirsiniz.

[cybergah.com](https://cybergah.com/tr/) · [Instagram](https://www.instagram.com/cybergahnet/) ·
[TikTok](https://www.tiktok.com/@cybergeh) · [X @cyberagent2112](https://x.com/cyberagent2112)

---

## Kurdî (Kurmancî)

**CYBERGAH EDİTÖR** edîtoreke vîdyoyê ya belaş û çavkaniya vekirî ye. Her tişt li ser komputera we tê kirin. Tu vîdyo, deng an proje nayên barkirin. Hesab, reklam û statîstîk tune ne.

- Xeta demê ya pir-rêç (vîdyo, deng, nivîs, stîker), parçekirin, birrîn, kişandin û berdan.
- Pêşdîtina rast-dem, rengan, guhêrbar, maske û keyframe.
- Binnivîsa xweber: axaftinê dinivîse (Tirkî, Îngilîzî, **Kurmancî**) û bêyî înternetê werdigerîne.
- Derxistin: MP4, WebM, MOV (ProRes), GIF, MP3, WAV, heta 4K, bi kerta grafîkê.
- Di nav bernameyê de rêbera 30 beşî.

**Daxistin:** ji rûpela **[Releases](../../releases/latest)** pela `CYBERGAH-EDITOR_<guherto>_x64-setup.exe` (Windows), `_universal.dmg` (macOS) an `_amd64.deb` / `_amd64.AppImage` (Linux) an `_android.apk` (Android 7+) daxin. Heke Windows hişyarî bide, pêşî **Zêdetir agahî** û paşê **Dîsa jî bixebitîne** bitikînin. Li macOS: **Mîhengên Pergalê → Nepenîtî û Ewlehî → Dîsa jî Veke**.

**Nûkirin:** bername nûkirinên îmzekirî bixwe nîşan dide. Bêyî erêkirina we tiştek nayê daxistin.

**Lîsans:** koda çavkaniyê MIT e. FFmpeg, model û stîkerên AMEDSPOR lîsansên xwe hene. Têkilî: X [@seyfi_polat21](https://x.com/seyfi_polat21).

---

## English

**CYBERGAH EDİTÖR** is a free, open-source, privacy-first desktop video editor. Everything runs on your computer. No video, audio or project is ever uploaded, and there are no accounts, ads or usage statistics.

- Multi-track timeline (video, audio, text, stickers) with drag and drop, trim, split, ripple delete, snapping and markers.
- Real-time preview with on-canvas transform, masks, crop, keyframes, colour, looks, transitions, speed ramps and zoom.
- Automatic subtitles: speech-to-text in Turkish, English and **Kurmanji** with offline translation. AI vocal and music separation.
- Export to MP4 (with GPU acceleration), WebM, ProRes MOV, GIF, MP3 and WAV, from 480p to 4K, with a cover image that social networks show.
- A 30-chapter illustrated guide inside the app. The interface is in Turkish, Kurmanji and English.

- **Download:** see [Releases](../../releases/latest): Windows `CYBERGAH-EDITOR_<version>_x64-setup.exe`, macOS 11+ (Apple silicon and Intel) `_universal.dmg`, Linux `_amd64.deb` (Ubuntu 22.04+, Debian 12+) or `_amd64.AppImage`, Android 7.0+ `_android.apk`. Check them against `SHA256SUMS.txt`.
- **Unsigned build:** if Windows SmartScreen warns, click *More info*, then *Run anyway*. On macOS, open *System Settings → Privacy & Security* and click *Open Anyway* (or run `xattr -dr com.apple.quarantine "/Applications/CYBERGAH EDİTÖR.app"`).
- **Android:** one APK for 64-bit and 32-bit phones, with its own touch interface. Automatic subtitles, offline translation, AI vocal separation and the AMEDSPOR stickers are not included, and it does not update itself: install the new APK over the old one. Source: the [`android`](../../tree/android) branch.
- **Updates:** the desktop app checks this repository's latest release at start-up. Updates are signed and are only installed when you agree.
- **Privacy:** the app connects only to download the AI models you ask for, to check for updates, and to open links you click. See [GIZLILIK.md](GIZLILIK.md).
- **Build from source:**
  - Run `npm ci && npm run app:build`.
  - Put FFmpeg in `src-tauri/ffmpeg-bin/` and, on Windows, the DirectML and VC++ DLLs in `src-tauri/ort-bin/`. Linux / macOS: `bash scripts/build-ffmpeg-desktop.sh src-tauri/ffmpeg-bin` builds FFmpeg with the whisper filter.
  - macOS universal: `npx tauri build --target universal-apple-darwin`. The `build-desktop` GitHub workflow builds the macOS and Linux packages.
  - Generate your own updater key with `npx tauri signer generate`.
- **License:** the source code is MIT. FFmpeg (GPLv3 build), fonts (OFL), AI models and the AMEDSPOR stickers keep their own licenses or rights. The offline NLLB-200 model is non-commercial. Contact: X [@seyfi_polat21](https://x.com/seyfi_polat21).
