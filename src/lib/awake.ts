/** Android: keeps the screen on while something asks for it (MainActivity.Host). Elsewhere nothing happens. */
const wants = new Set<string>();

export function keepAwake(who: string, on: boolean) {
  if (on) wants.add(who);
  else wants.delete(who);
  (window as { KurguHost?: { keepAwake: (on: boolean) => void } }).KurguHost?.keepAwake(wants.size > 0);
}
