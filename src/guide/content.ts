import type { Locale } from "../i18n";
import tr from "./tr";
import en from "./en";
import ku from "./ku";

/**
 * One chapter of the user guide. `img` lists screenshots in public/guide/<locale>/<img>.jpg
 * (taken by tools/guide_shots.py from the demo project): the first above the text, the
 * rest below it.
 *
 * Body lines: "• " = list item, "! " = tip box, "## " = small heading, else a paragraph.
 */
export interface GuideSection {
  id: string;
  title: string;
  img: string[];
  body: string[];
}

export const GUIDE: Record<Locale, GuideSection[]> = { tr, en, ku };
