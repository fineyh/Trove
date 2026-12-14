// Light or dark as the phone is, and the browser's own bars to match.

const dark = window.matchMedia("(prefers-color-scheme: dark)");
const bar = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
let covered = false;

function apply(): void {
  document.documentElement.classList.toggle("dark", dark.matches);
  if (bar) bar.content = covered ? "#000000" : getComputedStyle(document.body).backgroundColor;
}

export function startTheme(): void {
  apply();
  dark.addEventListener("change", apply);
}

/** The viewer is black from edge to edge. */
export function coverTheme(on: boolean): void {
  covered = on;
  apply();
}
