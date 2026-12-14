// Where we are, kept in the URL hash so the phone's back gesture works.
// Only ids: the browser keeps these in its history.
//
//   #/<space>/<conversation>[/g][/<message in the viewer>]
import { useSyncExternalStore } from "react";

export interface Route {
  lib: string | null;
  conv: number | null;
  /** The conversation's pictures and videos as a grid. */
  grid: boolean;
  /** Message open in the viewer. */
  msg: number | null;
}

interface HistoryState {
  depth?: number;
  /** A sheet is open over the page; going back closes it. */
  sheet?: boolean;
}

const here = () => (window.history.state as HistoryState | null) ?? {};

function parse(hash: string): Route {
  const m = /^#\/([\w-]+)(?:\/(\d+)(\/g)?(?:\/(\d+))?)?$/.exec(hash);
  return {
    lib: m?.[1] ?? null,
    conv: m?.[2] ? Number(m[2]) : null,
    grid: m?.[3] !== undefined,
    msg: m?.[4] ? Number(m[4]) : null,
  };
}

function url(r: Route): string {
  if (r.lib === null) return "#/";
  if (r.conv === null) return `#/${r.lib}`;
  return `#/${r.lib}/${r.conv}${r.grid ? "/g" : ""}${r.msg === null ? "" : `/${r.msg}`}`;
}

/**
 * Whether the last change should move on screen. The browser's own back
 * gesture already slid the page; doing it again would play it twice.
 */
let animated = false;
export const isAnimated = () => animated;

let ours = false;
let afterBack: (() => void) | null = null;
window.addEventListener("popstate", (e) => {
  // Where the browser doesn't say, assume it has.
  const drawn = (e as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition;
  animated = ours || drawn === false;
  ours = false;
  const next = afterBack;
  afterBack = null;
  next?.();
});

function subscribe(fn: () => void): () => void {
  window.addEventListener("popstate", fn);
  return () => window.removeEventListener("popstate", fn);
}

/** Tell everyone who reads the route; history calls don't do that. */
function changed(): void {
  ours = true;
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function useRoute(): Route {
  return parse(useSyncExternalStore(subscribe, () => window.location.hash));
}

export function useSheetOpen(): boolean {
  return useSyncExternalStore(subscribe, () => here().sheet === true);
}

export function open(r: Route): void {
  window.history.pushState({ depth: (here().depth ?? 0) + 1 }, "", url(r));
  changed();
}

export function openSheet(): void {
  window.history.pushState({ depth: (here().depth ?? 0) + 1, sheet: true }, "", window.location.hash);
  changed();
}

/** Same page, other item: no new history entry. */
export function replace(r: Route): void {
  window.history.replaceState(here(), "", url(r));
  changed();
}

/** Go back, or to `parent` when this page was opened directly. */
export function back(parent: Route, then?: () => void): void {
  if ((here().depth ?? 0) > 0) {
    ours = true;
    afterBack = then ?? null;
    window.history.back();
  } else {
    replace(parent);
    then?.();
  }
}
