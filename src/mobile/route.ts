// Where we are, kept in the URL hash so the phone's back gesture works.
// Only ids: the browser keeps these in its history.
import { useSyncExternalStore } from "react";

export interface Route {
  conv: number | null;
  /** Message open in the viewer. */
  msg: number | null;
}

function parse(hash: string): Route {
  const m = /^#\/(\d+)(?:\/(\d+))?$/.exec(hash);
  return { conv: m ? Number(m[1]) : null, msg: m?.[2] ? Number(m[2]) : null };
}

function subscribe(fn: () => void): () => void {
  window.addEventListener("popstate", fn);
  return () => window.removeEventListener("popstate", fn);
}

export function useRoute(): Route {
  return parse(useSyncExternalStore(subscribe, () => window.location.hash));
}

function url(r: Route): string {
  return r.conv === null ? "#/" : r.msg === null ? `#/${r.conv}` : `#/${r.conv}/${r.msg}`;
}

/** Entries of ours below the current one: without any, "back" would leave. */
const depth = () => (window.history.state as { depth?: number } | null)?.depth ?? 0;

export function open(r: Route): void {
  window.history.pushState({ depth: depth() + 1 }, "", url(r));
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Same page, other item: no new history entry. */
export function replace(r: Route): void {
  window.history.replaceState(window.history.state, "", url(r));
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function back(parent: Route): void {
  if (depth() > 0) window.history.back();
  else replace(parent);
}
