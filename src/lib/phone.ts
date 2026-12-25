import { useSyncExternalStore } from "react";

/** Narrow screens, and touch screens too short for the desktop layout (phone landscape). */
const QUERY = "(max-width: 760px), (pointer: coarse) and (max-height: 520px)";

/** Android always gets the touch interface, tablets included. */
export const isAndroid = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);

const mq = typeof window !== "undefined" && window.matchMedia ? window.matchMedia(QUERY) : null;

export function isPhone(): boolean {
  return isAndroid || !!mq?.matches;
}

function subscribe(cb: () => void) {
  mq?.addEventListener("change", cb);
  return () => mq?.removeEventListener("change", cb);
}

/** True while the phone layout is in use; re-renders when the screen crosses the breakpoint. */
export function usePhone(): boolean {
  return useSyncExternalStore(subscribe, isPhone, () => false);
}
