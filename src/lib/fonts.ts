/**
 * Bundled title fonts (public/fonts, SIL Open Font License 1.1 — licences in
 * public/fonts/licenses). Every family here covers Turkish and Kurmancî
 * letters (ğ ş ı İ ê î û). Text is rasterized in the webview for both the
 * preview and the export, so the same files serve both.
 */
interface Face {
  family: string;
  file: string;
  weight?: number | string;
  style?: "normal" | "italic";
}

const FACES: Face[] = [
  { family: "Inter", file: "Inter-Regular.ttf", weight: 400 },
  { family: "Inter", file: "Inter-Bold.ttf", weight: 700 },
  { family: "Inter", file: "Inter-Black.ttf", weight: 900 },
  { family: "Inter", file: "Inter-Italic.ttf", weight: 400, style: "italic" },
  { family: "Montserrat", file: "Montserrat-Regular.ttf", weight: 400 },
  { family: "Montserrat", file: "Montserrat-Bold.ttf", weight: 700 },
  { family: "Montserrat", file: "Montserrat-ExtraBold.ttf", weight: 800 },
  { family: "Montserrat", file: "Montserrat-Black.ttf", weight: 900 },
  { family: "Hanken Grotesk", file: "HankenGrotesk-Regular.ttf", weight: 400 },
  { family: "Hanken Grotesk", file: "HankenGrotesk-Medium.ttf", weight: 500 },
  { family: "Hanken Grotesk", file: "HankenGrotesk-SemiBold.ttf", weight: 600 },
  { family: "Hanken Grotesk", file: "HankenGrotesk-Bold.ttf", weight: 700 },
  { family: "Hanken Grotesk", file: "HankenGrotesk-Italic.ttf", weight: 400, style: "italic" },
  { family: "Space Grotesk", file: "SpaceGrotesk-Regular.ttf", weight: 400 },
  { family: "Space Grotesk", file: "SpaceGrotesk-Medium.ttf", weight: 500 },
  { family: "Space Grotesk", file: "SpaceGrotesk-Bold.ttf", weight: 700 },
  { family: "DM Serif Display", file: "DMSerifDisplay-Regular.ttf" },
  { family: "DM Serif Display", file: "DMSerifDisplay-Italic.ttf", style: "italic" },
  { family: "Google Sans Code", file: "GoogleSansCode-Variable.ttf", weight: "300 800" },
  { family: "Pixelify Sans", file: "PixelifySans-Variable.ttf", weight: "400 700" },
  { family: "Anton", file: "Anton-Regular.ttf" },
  { family: "Bebas Neue", file: "BebasNeue-Regular.ttf" },
  { family: "Archivo Black", file: "ArchivoBlack-Regular.ttf" },
  { family: "Staatliches", file: "Staatliches-Regular.ttf" },
  { family: "Secular One", file: "SecularOne-Regular.ttf" },
  { family: "Hammersmith One", file: "HammersmithOne-Regular.ttf" },
  { family: "Abril Fatface", file: "AbrilFatface-Regular.ttf" },
  { family: "Black Ops One", file: "BlackOpsOne-Regular.ttf" },
  { family: "Bangers", file: "Bangers-Regular.ttf" },
  { family: "Atomic Age", file: "AtomicAge-Regular.ttf" },
  { family: "Bungee Hairline", file: "BungeeHairline-Regular.ttf" },
  { family: "Lobster", file: "Lobster-Regular.ttf" },
  { family: "Pacifico", file: "Pacifico-Regular.ttf" },
  { family: "Caveat Brush", file: "CaveatBrush-Regular.ttf" },
  { family: "Shadows Into Light Two", file: "ShadowsIntoLightTwo-Regular.ttf" },
  { family: "Rubik Scribble", file: "RubikScribble-Regular.ttf" },
];

/** Font picker entries: [label, CSS font-family stack]. */
export const FONT_CHOICES: [string, string][] = [
  ["Inter", "Inter, Segoe UI, Arial, sans-serif"],
  ["Montserrat", "Montserrat, Arial, sans-serif"],
  ["Hanken Grotesk", "'Hanken Grotesk', Arial, sans-serif"],
  ["Space Grotesk", "'Space Grotesk', Arial, sans-serif"],
  ["Anton", "Anton, Impact, sans-serif"],
  ["Bebas Neue", "'Bebas Neue', Impact, sans-serif"],
  ["Archivo Black", "'Archivo Black', Arial Black, sans-serif"],
  ["Staatliches", "Staatliches, Impact, sans-serif"],
  ["Secular One", "'Secular One', Arial, sans-serif"],
  ["Hammersmith One", "'Hammersmith One', Arial, sans-serif"],
  ["Black Ops One", "'Black Ops One', Impact, sans-serif"],
  ["Bangers", "Bangers, Impact, sans-serif"],
  ["Atomic Age", "'Atomic Age', serif"],
  ["Bungee Hairline", "'Bungee Hairline', sans-serif"],
  ["Pixelify Sans", "'Pixelify Sans', monospace"],
  ["Google Sans Code", "'Google Sans Code', Consolas, monospace"],
  ["DM Serif Display", "'DM Serif Display', Georgia, serif"],
  ["Abril Fatface", "'Abril Fatface', Georgia, serif"],
  ["Lobster", "Lobster, cursive"],
  ["Pacifico", "Pacifico, cursive"],
  ["Caveat Brush", "'Caveat Brush', cursive"],
  ["Shadows Into Light", "'Shadows Into Light Two', cursive"],
  ["Rubik Scribble", "'Rubik Scribble', cursive"],
  ["Arial", "Arial, sans-serif"],
  ["Georgia", "Georgia, serif"],
  ["Times New Roman", "Times New Roman, serif"],
  ["Impact", "Impact, sans-serif"],
  ["Trebuchet MS", "Trebuchet MS, sans-serif"],
  ["Verdana", "Verdana, sans-serif"],
  ["Courier New", "Courier New, monospace"],
  ["Comic Sans MS", "Comic Sans MS, cursive"],
];

let loading: Promise<void> | null = null;

/** Registers and loads every bundled face once (preview redraws when done). */
export function loadBundledFonts(): Promise<void> {
  if (loading) return loading;
  const base = `${import.meta.env.BASE_URL ?? "/"}fonts/`;
  loading = Promise.all(
    FACES.map(async (f) => {
      try {
        const face = new FontFace(f.family, `url("${base}${f.file}")`, {
          weight: String(f.weight ?? 400),
          style: f.style ?? "normal",
        });
        document.fonts.add(await face.load());
      } catch {
        /* a missing face falls back to the next font in the stack */
      }
    }),
  ).then(() => undefined);
  return loading;
}
