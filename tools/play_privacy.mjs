// Writes docs/play/gizlilik.html (the page for Google Play's privacy policy link) from src/guide/privacy-phone.ts.
import { writeFileSync } from "node:fs";
import { PRIVACY_PHONE, PRIVACY_DATE } from "../src/guide/privacy-phone.ts";
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const part = ([lang, { title, body }]) => {
  let list = false;
  const out = [`<section lang="${lang}" id="${lang}"><h1>CYBERGAH EDİTÖR: ${esc(title)}</h1><p class="d">${PRIVACY_DATE}</p>`];
  for (const l of body) {
    const item = l.startsWith("• ");
    if (item !== list) out.push(item ? "<ul>" : "</ul>");
    list = item;
    out.push(item ? `<li>${esc(l.slice(2))}</li>` : l.startsWith("## ") ? `<h2>${esc(l.slice(3))}</h2>` : `<p>${esc(l)}</p>`);
  }
  if (list) out.push("</ul>");
  return out.join("\n") + "</section>";
};
writeFileSync("docs/play/gizlilik.html", `<!DOCTYPE html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CYBERGAH EDİTÖR: Gizlilik politikası / Privacy policy</title>
<style>body{max-width:720px;margin:0 auto;padding:24px 18px;font:16px/1.6 system-ui,sans-serif;color:#1c1e24;background:#fff}h1{font-size:24px;line-height:1.3}h2{font-size:18px;margin-top:28px}.d{color:#666}nav a{margin-right:16px;color:#c62828}section{border-top:1px solid #ddd;margin-top:24px}</style></head>
<body><nav><a href="#tr">Türkçe</a><a href="#en">English</a><a href="#ku">Kurdî</a></nav>
${Object.entries(PRIVACY_PHONE).map(part).join("\n")}
</body></html>
`);
