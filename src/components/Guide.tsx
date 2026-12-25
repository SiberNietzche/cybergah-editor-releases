import { useEffect, useMemo, useRef, useState } from "react";
import { useEditor } from "../store/editor";
import { translate, useI18n, useT, type MessageKey } from "../i18n";
import { GUIDE } from "../guide/content";
import { GUIDE_PHONE } from "../guide/phone";
import { isAndroid } from "../lib/phone";
import { Modal } from "./ui";

/** Lowercase without Turkish/Kurdish dotted-letter differences, for the search box. */
const fold = (s: string) => s.toLocaleLowerCase("tr").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ı/g, "i");

/** The user guide: chapters on the left (searchable), text and real screenshots on the right. */
export function GuideDialog() {
  const tr = useT();
  const locale = useI18n((s) => s.locale);
  // The phone app has its own guide; {key} in it is the interface text of that key.
  const sections = useMemo(() => {
    if (!isAndroid) return GUIDE[locale] ?? GUIDE.en;
    const fill = (l: string) => l.replace(/\{([\w.]+)\}/g, (_, k) => translate(locale, k as MessageKey).replace(/…$/, ""));
    return GUIDE_PHONE[locale].map((x) => ({ ...x, body: x.body.map(fill) }));
  }, [locale]);
  const [active, setActive] = useState(sections[0].id);
  /** Phone: the list of chapters first, then one chapter with a way back. */
  const [reading, setReading] = useState(false);
  const [query, setQuery] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const section = sections.find((s) => s.id === active) ?? sections[0];
  const index = sections.indexOf(section);
  const shown = useMemo(() => {
    const q = fold(query.trim());
    return q ? sections.filter((s) => fold(s.title + " " + s.body.join(" ")).includes(q)) : sections;
  }, [query, sections]);

  // Braces matter: newer browsers return a Promise from scrollTo, and an effect may only return a clean-up function.
  useEffect(() => {
    body.current?.scrollTo({ top: 0 });
  }, [active]);

  const [first, ...more] = section.img;
  return (
    <Modal title={tr("guide.title")} width={1100} onClose={() => useEditor.getState().openDialog(null)}>
      <div className={`guide ${reading ? "reading" : ""}`}>
        <nav className="guide-nav" aria-label={tr("guide.title")}>
          <input
            className="guide-search"
            type="search"
            value={query}
            placeholder={tr("guide.search")}
            aria-label={tr("guide.search")}
            onChange={(e) => setQuery(e.target.value)}
          />
          {shown.map((s) => (
            <button key={s.id} type="button" className={s.id === section.id ? "on" : ""} onClick={() => (setActive(s.id), setReading(true))}>
              <span className="guide-num">{sections.indexOf(s) + 1}</span>
              {s.title}
            </button>
          ))}
          {shown.length === 0 && <div className="guide-empty">{tr("guide.noMatch")}</div>}
        </nav>
        <article className="guide-body" ref={body}>
          <button type="button" className="btn guide-back" onClick={() => setReading(false)}>
            ← {tr("guide.title")}
          </button>
          <h3>{section.title}</h3>
          {first && <img src={`/guide/${locale}/${first}.jpg`} alt={section.title} loading="lazy" />}
          {section.body.map((line, i) =>
            line.startsWith("• ") ? (
              <p key={i} className="guide-item">
                {line.slice(2)}
              </p>
            ) : line.startsWith("! ") ? (
              <p key={i} className="guide-note">
                {line.slice(2)}
              </p>
            ) : line.startsWith("## ") ? (
              <h4 key={i}>{line.slice(3)}</h4>
            ) : (
              <p key={i}>{line}</p>
            ),
          )}
          {more.map((m) => (
            <img key={m} src={`/guide/${locale}/${m}.jpg`} alt={section.title} loading="lazy" />
          ))}
          <div className="guide-pager">
            <button type="button" className="btn" disabled={index === 0} onClick={() => setActive(sections[index - 1].id)}>
              ← {tr("guide.prev")}
            </button>
            <span>
              {index + 1} / {sections.length}
            </span>
            <button type="button" className="btn primary" disabled={index === sections.length - 1} onClick={() => setActive(sections[index + 1].id)}>
              {tr("guide.next")} →
            </button>
          </div>
        </article>
      </div>
    </Modal>
  );
}
