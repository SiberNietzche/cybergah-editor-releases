// Minimal stroke icon set (24×24, currentColor). Paths drawn for this project.
const PATHS: Record<string, string> = {
  play: "M7 5v14l12-7z",
  pause: "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z",
  prev: "M6 5v14M18 6l-9 6 9 6z",
  next: "M18 5v14M6 6l9 6-9 6z",
  stepBack: "M15 6l-6 6 6 6",
  stepFwd: "M9 6l6 6-6 6",
  undo: "M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3",
  redo: "M15 14l5-5-5-5M20 9H10a6 6 0 000 12h3",
  split: "M12 3v18M7 8l-3 4 3 4M17 8l3 4-3 4",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  magnet: "M6 3v8a6 6 0 0012 0V3h-4v8a2 2 0 01-4 0V3zM6 7h4M14 7h4",
  zoomIn: "M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-5-5M11 8v6M8 11h6",
  zoomOut: "M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-5-5M8 11h6",
  fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  plus: "M12 5v14M5 12h14",
  file: "M14 3H6v18h12V7zM14 3v4h4",
  folder: "M3 6h6l2 2h10v11H3z",
  save: "M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6",
  export: "M12 15V3M7 8l5-5 5 5M5 14v6h14v-6",
  globe: "M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  keyboard: "M3 7h18v11H3zM7 11h.01M11 11h.01M15 11h.01M7 14.5h10",
  info: "M12 3a9 9 0 100 18 9 9 0 000-18zM12 11v6M12 7.5v.5",
  book: "M4 5.5A2.5 2.5 0 016.5 3H20v15H6.5A2.5 2.5 0 004 20.5zM4 20.5A2.5 2.5 0 006.5 23H20v-5M8 7h8M8 11h6",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 100 6 3 3 0 000-6z",
  eyeOff: "M3 3l18 18M10.6 6.1A10 10 0 0112 6c6 0 10 6 10 6a17 17 0 01-3 3.6M6.5 7.6C3.9 9.4 2 12 2 12s4 7 10 7a9.5 9.5 0 004.4-1.1M9.9 10a3 3 0 004.2 4.2",
  volume: "M4 9h4l5-4v14l-5-4H4zM16.5 8.5a5 5 0 010 7M19 6a8.5 8.5 0 010 12",
  mute: "M4 9h4l5-4v14l-5-4H4zM17 9l5 5M22 9l-5 5",
  lock: "M6 11h12v9H6zM8.5 11V7.5a3.5 3.5 0 017 0V11",
  unlock: "M6 11h12v9H6zM8.5 11V7.5a3.5 3.5 0 016.8-1.2",
  text: "M5 6V4h14v2M12 4v16M9 20h6",
  image: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 9a1 1 0 100-.01",
  music: "M9 18V5l11-2v13M9 18a3 3 0 11-6 0 3 3 0 016 0zM20 16a3 3 0 11-6 0 3 3 0 016 0z",
  video: "M3 6h13v12H3zM16 10l5-3v10l-5-3z",
  shapes: "M4 13h7v7H4zM17.5 4l4 7h-8zM17.5 14a3 3 0 100 6 3 3 0 000-6z",
  close: "M6 6l12 12M18 6L6 18",
  check: "M5 12l5 5 9-10",
  alert: "M12 3l10 18H2zM12 10v5M12 18v.5",
  settings: "M12 9a3 3 0 100 6 3 3 0 000-6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 01-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 010-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 014 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 010 4h-.1a1.7 1.7 0 00-1.5 1z",
  marker: "M6 3h12v12l-6 6-6-6z",
  fullscreen: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5",
  reset: "M4 4v6h6M20 12a8 8 0 01-14.9 4M4 12a8 8 0 0114.9-4",
  bold: "M7 4h6a4 4 0 010 8H7zM7 12h7a4 4 0 010 8H7z",
  italic: "M10 4h8M6 20h8M15 4L9 20",
  alignLeft: "M4 6h16M4 10h10M4 14h16M4 18h10",
  alignCenter: "M4 6h16M7 10h10M4 14h16M7 18h10",
  alignRight: "M4 6h16M10 10h10M4 14h16M10 18h10",
  ripple: "M3 12h6M15 12h6M9 7v10M15 7v10M12 4v3M12 17v3",
  transition: "M4 5l8 7-8 7zM20 5l-8 7 8 7z",
  templates: "M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z",
  paste: "M9 4h6v3H9zM7 5H5v15h14V5h-2M9 12h6M9 16h4",
  trimLeft: "M10 4v16M14 8l4 4-4 4M4 8v8",
  trimRight: "M14 4v16M10 8l-4 4 4 4M20 8v8",
  target: "M12 3v4M12 17v4M3 12h4M17 12h4M12 9a3 3 0 100 6 3 3 0 000-6z",
  sliders: "M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4",
  tools: "M14.5 6.5a4 4 0 00-5.4 5.1L4 16.7 7.3 20l5.1-5.1a4 4 0 005.1-5.4l-2.6 2.6-2.4-.6-.6-2.4z",
  crop: "M6 2v14a2 2 0 002 2h14M2 6h14a2 2 0 012 2v14",
  layout: "M3 4h18v16H3zM12 4v16M12 12h9",
  mask: "M12 4a8 8 0 100 16 8 8 0 000-16zM4 12h16M12 4v16",
  badge: "M12 3l2.5 5 5.5.8-4 3.9.9 5.5L12 15.6 7.1 18.2l.9-5.5-4-3.9 5.5-.8z",
  cc:"M3 5h18v14H3zM10.5 10a2.5 2.5 0 100 4M17.5 10a2.5 2.5 0 100 4",
  detach:"M3 6h12v8H3zM15 9l5-3v8l-5-3M5 19h2l3-2v6l-3-2H5zM14 18.5a3 3 0 010 3M17 17a6 6 0 010 6",
  join:"M4 12h16M8 8l-4 4 4 4M16 8l4 4-4 4M12 4v4M12 16v4",
  rotate:"M20 11a8 8 0 10-2.3 5.7M20 4v7h-7",
  fill: "M3 7V3h4M17 3h4v4M21 17v4h-4M7 21H3v-4M8 8h8v8H8z",
  slowmo: "M12 4a8 8 0 100 16 8 8 0 000-16zM12 8v4l-3 2M3 3l3 3",
  looks: "M12 3a9 9 0 100 18 9 9 0 000-18zM12 3v18M12 7h4M12 11h6M12 15h5M12 19h2",
  palette: "M12 3a9 9 0 000 18c1.2 0 2-.8 2-1.8 0-1.4-1.2-1.6-1.2-2.7 0-1 .8-1.5 1.8-1.5H17a4 4 0 004-4c0-4.4-4-8-9-8zM7.5 11a1 1 0 100-.01M10 7a1 1 0 100-.01M15 7.5a1 1 0 100-.01",
  eyedropper: "M17.7 3.3a2.4 2.4 0 0 1 3.4 3.4l-2.8 2.8 1 1-1.4 1.4-1-1-7.6 7.6H6.5L4 21l-1-1 2.5-2.5v-2.8l7.6-7.6-1-1 1.4-1.4 1 1zM7.5 15.5v1h1l7.3-7.3-1-1z",
  sparkle:"M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z",
  sticker: "M4 4h11l5 5v11H4zM15 4v5h5M8.5 13.5a4 4 0 007 0M9 10h.01M15 10h.01",
  menu: "M4 7h16M4 12h16M4 17h16",
  more: "M5 12h.01M12 12h.01M19 12h.01",
};

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 18, className }: { name: IconName | string; size?: number; className?: string }) {
  const filled = name === "play" || name === "pause" || name === "prev" || name === "next" || name === "marker";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={filled ? 1.5 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d={PATHS[name] ?? ""} />
    </svg>
  );
}
