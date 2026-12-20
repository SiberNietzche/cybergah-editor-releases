import { useEditor } from "../store/editor";
import { useT } from "../i18n";
import { shortTime } from "../lib/util";
import { projectDuration } from "../types/project";

export function StatusBar() {
  const tr = useT();
  const ffmpeg = useEditor((s) => s.ffmpeg);
  const dirty = useEditor((s) => s.dirty);
  const filePath = useEditor((s) => s.filePath);
  const clips = useEditor((s) => s.project.tracks.reduce((n, t) => n + t.clips.length, 0));
  const media = useEditor((s) => s.project.media.length);
  const duration = useEditor((s) => projectDuration(s.project));
  const zoom = useEditor((s) => s.zoom);
  const selected = useEditor((s) => s.selected.length);

  const gpu = ffmpeg?.hardwareEncoders[0]?.replace("h264_", "").toUpperCase();

  return (
    <footer className="statusbar">
      <span className="item">
        <span className={`led ${ffmpeg ? (ffmpeg.available ? "ok" : "err") : ""}`} />
        {ffmpeg?.available ? tr("ffmpeg.ok") : ffmpeg ? tr("status.ffmpegMissing") : "FFmpeg…"}
      </span>
      {ffmpeg?.available && (
        <span className="item optional">
          {tr("export.encoder")}: <b>{gpu ? `${gpu} (GPU)` : tr("status.cpu")}</b>
        </span>
      )}
      <span className="item">
        {tr("inspector.duration")}: <b>{shortTime(duration)}</b>
      </span>
      <span className="item optional">{tr("status.counts", { media, clips })}</span>
      {selected > 0 && <span className="item">{tr("status.selected", { count: selected })}</span>}
      <span className="spacer" />
      <span className="item optional">
        {tr("status.zoom")}: <b>{Math.round(zoom)} px/s</b>
      </span>
      <span className="item" title={filePath ?? undefined}>
        <span className={`led ${dirty ? "warn" : "ok"}`} />
        {dirty ? tr("project.unsaved") : filePath ? tr("status.saved") : tr("status.autosave")}
      </span>
    </footer>
  );
}
