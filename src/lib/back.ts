import { useEffect, useRef } from "react";

/**
 * The back button closes the topmost open thing (sheet, dialog, menu, full screen).
 * The Android app asks `__kurguBack` (MainActivity). A plain browser only has its
 * history: there one extra entry is kept while anything closable is open.
 */
const open: { close: () => void }[] = [];
let guarded = false;
let dropping = false;
let timer = 0;

/** Adds or drops the history entry; delayed so that closing one thing and opening another keeps it. */
function settle() {
  if ("KurguHost" in window) return;
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    if (open.length && !guarded) {
      guarded = true;
      history.pushState({ guard: true }, "");
    } else if (!open.length && guarded) {
      guarded = false;
      dropping = true;
      history.back();
    }
  }, 0);
}

if (typeof window !== "undefined") {
  (window as { __kurguBack?: () => boolean }).__kurguBack = () => {
    const top = open[open.length - 1];
    top?.close();
    return !!top;
  };
  window.addEventListener("popstate", () => {
    if (dropping) {
      dropping = false;
      return settle();
    }
    guarded = false;
    open[open.length - 1]?.close();
    settle();
  });
}

/** While `active`, the back button calls `close`: the last one opened first, `last` ones after all others. */
export function useBack(active: boolean, close: () => void, last = false) {
  const fn = useRef(close);
  fn.current = close;
  useEffect(() => {
    if (!active) return;
    const me = { close: () => fn.current() };
    if (last) open.unshift(me);
    else open.push(me);
    settle();
    return () => {
      open.splice(open.indexOf(me), 1);
      settle();
    };
  }, [active, last]);
}
