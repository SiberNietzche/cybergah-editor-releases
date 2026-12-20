import type { Clip, MediaItem, Project } from "../types/project";
import { clipEnd, projectDuration } from "../types/project";
import { srcSpan } from "../engine/speed";

/**
 * The edit as FCPXML 1.9 (idea from Editroom's FCPXMLExporter, MIT): opens in
 * DaVinci Resolve (Windows too) and Final Cut Pro. Carries the cuts — which
 * media, where, which part of it, at what speed — and the markers. Text,
 * effects, colour and transitions stay in CYBERGAH EDİTÖR.
 *
 * Everything hangs off one gap that spans the edit: the bottom video track is
 * lane 1, tracks above it go higher, sound tracks go below zero.
 */

/** Frame rate as num/den (NTSC rates exactly). */
function rate(fps: number): { num: number; den: number } {
  for (const [f, num] of [
    [23.976, 24000],
    [29.97, 30000],
    [59.94, 60000],
  ] as const) {
    if (Math.abs(fps - f) < 0.01) return { num, den: 1001 };
  }
  return { num: Math.max(1, Math.round(fps)), den: 1 };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** `file:///C:/a%20b.mp4` (or file:///home/…) for a local path. */
function fileUrl(path: string): string {
  const p = path.replace(/\\/g, "/");
  const enc = p
    .split("/")
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join("/");
  return enc.startsWith("/") ? `file://${enc}` : `file:///${enc}`;
}

export function toFcpxml(project: Project): string {
  const { width, height, fps } = project.settings;
  const r = rate(fps || 30);
  /** Seconds as a whole number of frames: "N/Ds". */
  const tm = (sec: number) => {
    const frames = Math.round((Math.max(0, sec) * r.num) / r.den);
    return frames === 0 ? "0s" : `${frames * r.den}/${r.num}s`;
  };
  const frameDur = `${r.den}/${r.num}s`;
  const total = projectDuration(project);

  const used = new Set<string>();
  for (const t of project.tracks) for (const c of t.clips) if (c.kind === "media" && c.mediaId) used.add(c.mediaId);
  const media = project.media.filter((m) => used.has(m.id));
  const ref = new Map(media.map((m, i) => [m.id, `r${i + 2}`]));
  // Each picture keeps its own size (a vertical phone clip in a landscape edit).
  const fmt = new Map(media.filter((m) => m.kind !== "audio").map((m, i) => [m.id, `f${i + 1}`]));
  const formats = media
    .filter((m) => m.kind !== "audio")
    .map((m) => {
      const mr = rate(m.fps || fps || 30);
      return `    <format id="${fmt.get(m.id)}" frameDuration="${mr.den}/${mr.num}s" width="${m.width || width}" height="${m.height || height}"/>`;
    })
    .join("\n");

  const assets = media
    .map((m) => {
      const dur = m.kind === "image" ? 3600 : m.duration;
      const video = m.kind !== "audio";
      return (
        `    <asset id="${ref.get(m.id)}" name="${esc(m.name)}" start="0s" duration="${tm(dur)}" hasVideo="${video ? 1 : 0}"` +
        ` hasAudio="${m.hasAudio ? 1 : 0}"${video ? ` format="${fmt.get(m.id)}"` : ""}${m.hasAudio ? ` audioSources="1" audioChannels="2" audioRate="48000"` : ""}>\n` +
        `      <media-rep kind="original-media" src="${esc(fileUrl(m.path))}"/>\n` +
        `    </asset>`
      );
    })
    .join("\n");

  // Lanes: video tracks bottom-up from 1, sound tracks downward from -1.
  const lanes = new Map<string, number>();
  let up = 0;
  let down = 0;
  for (let i = project.tracks.length - 1; i >= 0; i--) {
    const t = project.tracks[i];
    if (t.kind === "video") lanes.set(t.id, ++up);
  }
  for (const t of project.tracks) if (t.kind === "audio") lanes.set(t.id, -++down);

  const clipXml = (c: Clip, m: MediaItem, lane: number, muted: boolean) => {
    const span = m.kind === "image" ? c.duration : srcSpan(c);
    const speedy = m.kind !== "image" && Math.abs(span - c.duration) > 1e-3;
    const name = esc(c.name || m.name);
    const parts: string[] = [];
    if (speedy) {
      // Constant speed (a ramp becomes its average speed).
      parts.push(`        <timeMap>\n          <timept time="0s" value="${tm(c.inPoint)}" interp="linear"/>\n          <timept time="${tm(c.duration)}" value="${tm(c.inPoint + span)}" interp="linear"/>\n        </timeMap>`);
    }
    const vol = muted || c.volume <= 0 ? -96 : 20 * Math.log10(Math.max(1e-4, c.volume));
    if (m.hasAudio && Math.abs(vol) > 0.05) parts.push(`        <adjust-volume amount="${vol.toFixed(1)}dB"/>`);
    const start = m.kind === "image" ? 0 : c.inPoint;
    const open = `      <asset-clip ref="${ref.get(m.id)}" lane="${lane}" offset="${tm(c.start)}" name="${name}" start="${tm(start)}" duration="${tm(c.duration)}" tcFormat="NDF"`;
    return parts.length ? `${open}>\n${parts.join("\n")}\n      </asset-clip>` : `${open}/>`;
  };

  const clips: string[] = [];
  for (const t of project.tracks) {
    const lane = lanes.get(t.id);
    if (lane === undefined || t.hidden) continue;
    for (const c of [...t.clips].sort((a, b) => a.start - b.start)) {
      const m = c.kind === "media" ? project.media.find((x) => x.id === c.mediaId) : undefined;
      if (!m || clipEnd(c) <= c.start) continue;
      clips.push(clipXml(c, m, lane, t.muted));
    }
  }
  const markers = project.markers
    .filter((mk) => mk.time <= total)
    .map((mk) => `      <marker start="${tm(mk.time)}" duration="${frameDur}" value="${esc(mk.label || "Marker")}"/>`);

  const name = esc(project.name || "CYBERGAH");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
    <format id="r1" frameDuration="${frameDur}" width="${width}" height="${height}"/>
${formats}
${assets}
  </resources>
  <library>
    <event name="${name}">
      <project name="${name}">
        <sequence format="r1" duration="${tm(total)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">
          <spine>
    <gap name="Gap" offset="0s" start="0s" duration="${tm(total)}">
${[...markers, ...clips].join("\n")}
    </gap>
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
}
