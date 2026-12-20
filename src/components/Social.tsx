import { openUrl } from "../lib/api";
import { useT } from "../i18n";

/** CYBERGAH accounts shown in the About dialog. */
const SITE = "https://cybergah.com/tr/";
const FEEDBACK = "https://x.com/seyfi_polat21";
const LINKS: { id: Brand; name: string; handle: string; url: string }[] = [
  { id: "x", name: "X", handle: "@seyfi_polat21", url: "https://x.com/seyfi_polat21" },
  { id: "x", name: "X", handle: "@cyberagent2112", url: "https://x.com/cyberagent2112" },
  { id: "tiktok", name: "TikTok", handle: "@cybergeh", url: "https://www.tiktok.com/@cybergeh" },
  { id: "instagram", name: "Instagram", handle: "@cybergahnet", url: "https://www.instagram.com/cybergahnet/" },
];

type Brand = "x" | "tiktok" | "instagram";

/* Brand marks (glyph paths from Simple Icons, CC0), drawn on each brand's own tile colours. */
const X_PATH = "M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z";
const TIKTOK_PATH =
  "M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z";

export function BrandMark({ brand, size = 36 }: { brand: Brand; size?: number }) {
  if (brand === "x")
    return (
      <svg width={size} height={size} viewBox="0 0 36 36" aria-hidden="true">
        <rect width="36" height="36" rx="9" fill="#000" />
        <path d={X_PATH} fill="#fff" transform="translate(8.5 8.5) scale(0.79)" />
      </svg>
    );
  if (brand === "tiktok")
    return (
      <svg width={size} height={size} viewBox="0 0 36 36" aria-hidden="true">
        <rect width="36" height="36" rx="9" fill="#000" />
        <g transform="translate(8 7.5) scale(0.84)">
          <path d={TIKTOK_PATH} fill="#25F4EE" transform="translate(-1 -1)" />
          <path d={TIKTOK_PATH} fill="#FE2C55" transform="translate(1 1)" />
          <path d={TIKTOK_PATH} fill="#fff" />
        </g>
      </svg>
    );
  // Instagram: the camera glyph on the brand gradient.
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" aria-hidden="true">
      <defs>
        <radialGradient id="ig-grad" cx="0.3" cy="1.07" r="1.2">
          <stop offset="0" stopColor="#FDF497" />
          <stop offset="0.08" stopColor="#FDF497" />
          <stop offset="0.45" stopColor="#FD5949" />
          <stop offset="0.6" stopColor="#D6249F" />
          <stop offset="0.9" stopColor="#285AEB" />
        </radialGradient>
      </defs>
      <rect width="36" height="36" rx="9" fill="url(#ig-grad)" />
      <rect x="8" y="8" width="20" height="20" rx="6" fill="none" stroke="#fff" strokeWidth="2.2" />
      <circle cx="18" cy="18" r="4.8" fill="none" stroke="#fff" strokeWidth="2.2" />
      <circle cx="23.6" cy="12.4" r="1.4" fill="#fff" />
    </svg>
  );
}

/** Official site, social accounts and the feedback address, opened in the browser. */
export function SocialLinks() {
  const tr = useT();
  return (
    <div className="social">
      <button type="button" className="social-site" onClick={() => void openUrl(SITE)}>
        <img src="/cybergah-logo.png" alt="" />
        <span>
          <strong>{tr("about.site")}</strong>
          <small>cybergah.com</small>
        </span>
      </button>

      <div className="social-title">{tr("about.follow")}</div>
      <div className="social-grid">
        {LINKS.map((l) => (
          <button key={l.url} type="button" className="social-card" title={l.url} onClick={() => void openUrl(l.url)}>
            <BrandMark brand={l.id} />
            <span>
              <strong>{l.name}</strong>
              <small>{l.handle}</small>
            </span>
          </button>
        ))}
      </div>

      <button type="button" className="social-feedback" onClick={() => void openUrl(FEEDBACK)}>
        <BrandMark brand="x" size={30} />
        <span>
          <strong>{tr("about.feedback")}</strong>
          <small>{tr("about.feedbackHint")} · @seyfi_polat21</small>
        </span>
      </button>
    </div>
  );
}
