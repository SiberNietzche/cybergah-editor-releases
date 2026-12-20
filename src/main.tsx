import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./glass.css"; // liquid glass buttons
import "./lib/glass";
import { initMediaServer } from "./lib/api";
import { loadBundledFonts } from "./lib/fonts";

void loadBundledFonts();

// Disable the browser context menu and zoom shortcuts — this is a desktop app.
window.addEventListener("contextmenu", (e) => {
  if (!(e.target as HTMLElement).closest("input, textarea")) e.preventDefault();
});

// Dev-only: the live store for automated UI / performance checks.
if (import.meta.env.DEV) {
  void import("./store/editor").then(({ useEditor }) => {
    (window as unknown as { __kurguEditor: typeof useEditor }).__kurguEditor = useEditor;
  });
}

// Dev-only: `?demo` fills the editor with sample clips for UI review in a plain browser.
if (import.meta.env.DEV && location.search.includes("demo")) {
  void import("./store/editor").then(async ({ useEditor }) => {
    const s = () => useEditor.getState(); // always read fresh state
    const sel = () => s().selected[0];
    s().addColorClip("#1e88e5");
    s().updateClip(sel(), { duration: 8, name: "Intro" });
    s().setEffect([sel()], { type: "vignette", intensity: 0.8 });
    s().setPlayhead(8);
    s().addColorClip("#7c4dff");
    s().updateClip(sel(), { duration: 6, name: "B-roll" });
    s().setTransition([sel()], { type: "slide-left", duration: 0.8 });
    s().setPlayhead(1);
    s().addTextClip({ content: "CYBERGAH", fontSize: 150 });
    s().updateClip(sel(), (c) => void (c.duration = 5));
    const title = sel();
    s().setPlayhead(9);
    s().addTextClip({ content: "Merhaba dünya", fontSize: 80, background: "#e8364fdd" });
    s().addEffectLayer({ effect: { type: "rgb-split", intensity: 0.9 } }, 1.5);
    s().setSubtitleTracks({
      tr: [
        { start: 0.5, end: 2.4, text: "Merhaba, bu kısa videoda\nprogramı tanıtıyoruz." },
        { start: 2.4, end: 4.8, text: "Önce güvenlik." },
      ],
    });
    s().setPlayhead(2.5);
    useEditor.setState({ zoom: 70, dirty: true, ffmpeg: { available: true, version: "ffmpeg 9.0.1", path: null, hardwareEncoders: ["h264_amf"] } });
    s().select([title]);
    if (location.search.includes("audio")) s().openAudioEditor(s().project.tracks.find((t) => t.kind === "video")!.clips[0].id);
    const q = new URLSearchParams(location.search);
    if (q.has("mask")) {
      const intro = s().project.tracks.find((t) => t.kind === "video")!.clips[0];
      s().updateClip(intro.id, (c) => {
        c.mask = { mode: "pixel", shape: "ellipse", x: 0.5, y: 0.45, w: 0.4, h: 0.5, amount: 0.7 };
        c.animOut = { type: "zoom", duration: 0.6 };
      });
      s().setPlayhead(2.5);
      s().select([intro.id]);
    }
    if (q.has("video")) {
      // Made-up media (no file behind it) so the video-only Inspector sections show.
      const fake = (id: string, name: string, kind: "video" | "audio" | "image", duration: number) => ({
        id, name, path: `C:/Demo/${name}`, kind, duration, width: kind === "audio" ? 0 : 1920, height: kind === "audio" ? 0 : 1080,
        fps: 30, hasAudio: kind !== "image", hasVideo: kind !== "audio", size: kind === "image" ? 240_000 : 48_000_000,
      });
      s().addMedia([fake("demo-v", "manzara.mp4", "video", 12), fake("demo-a", "muzik.mp3", "audio", 30), fake("demo-i", "logo.png", "image", 0)]);
      const id = s().addMediaClip("demo-v", undefined, 14);
      if (id) {
        s().select([id]);
        if (q.has("ramp")) {
          const { applyRampPreset } = await import("./engine/speed");
          s().updateClip(id, (c) => {
            applyRampPreset(c, "montage");
            c.zoom = { mode: "inOut", scale: 1.4, inLen: 1, outLen: 1, fx: 0.5, fy: 0.45, smooth: true };
          });
        }
      }
      // On the clip (and paused), so the keyframe tools are live.
      setTimeout(() => {
        s().setPlaying(false);
        s().setPlayhead(16);
      }, 600);
    }
    const dlg = q.get("dialog");
    if (dlg) s().openDialog(dlg as never);
  });
}

// Media URLs depend on the loopback server address: resolve it before the first render.
void initMediaServer().finally(() =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);
