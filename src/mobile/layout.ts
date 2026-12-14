// Tablets and unfolded phones show the list beside the conversation. A phone
// on its side is wide too, but too low for that.
import { useSyncExternalStore } from "react";

const wide = window.matchMedia("(min-width: 640px) and (min-height: 480px)");

function subscribe(fn: () => void): () => void {
  wide.addEventListener("change", fn);
  return () => wide.removeEventListener("change", fn);
}

/** Changes while looking: folding, turning, sharing the screen. */
export const useWide = (): boolean => useSyncExternalStore(subscribe, () => wide.matches);
