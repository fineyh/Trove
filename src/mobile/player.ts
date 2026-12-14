// The one video element of this page. Every video plays in it, because an
// iPhone lets a page start a video by itself only in an element that has been
// loaded during a tap. A new element per video would have to earn that again.

let el: HTMLVideoElement | null = null;
/** Where to go on once a video that was fetched anew is there. */
let place: { src: string; at: number } | null = null;

export function player(): HTMLVideoElement {
  if (!el) {
    const v = (el = document.createElement("video"));
    v.playsInline = true;
    v.preload = "auto";
    v.addEventListener("loadedmetadata", () => {
      if (place?.src === v.src) v.currentTime = place.at;
      place = null;
    });
  }
  return el;
}

/** The first tap anywhere on the page is enough for all videos after it. */
export function armPlayer(): void {
  window.addEventListener(
    "click",
    () => {
      const v = player();
      if (!v.getAttribute("src")) v.load();
    },
    { once: true, capture: true },
  );
}

/** Fetch the video anew and go on from the same place. */
export function revive(v: HTMLVideoElement): void {
  // Tried before and still nothing there: its own time is back at 0.
  if (place?.src !== v.src || v.currentTime > 0) place = { src: v.src, at: v.currentTime };
  v.load();
  void v.play().catch(() => {});
}

const CHECK_MS = 1000;
/** Seconds without any sign of life before each new try. */
const PATIENCE = [4, 6, 10];

/**
 * iPhones sometimes stop loading a video without saying so: no error, no
 * data, for good. While it should be playing and neither its time nor its
 * data moves, load it again; `onDead` after the last try.
 */
export function watch(v: HTMLVideoElement, onDead: () => void): () => void {
  let pos = -1;
  let end = -1;
  let still = 0;
  let tries = 0;
  const alive = () => void (still = 0);
  const timer = window.setInterval(() => {
    const at = v.currentTime;
    const loaded = v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0;
    if (at !== pos && pos >= 0 && !v.seeking && v.readyState >= 3) tries = 0;
    const idle = v.paused || v.ended || document.hidden || at !== pos || loaded !== end;
    pos = at;
    end = loaded;
    still = idle ? 0 : still + 1;
    if (tries < PATIENCE.length && still >= PATIENCE[tries]) {
      still = 0;
      tries++;
      revive(v);
    } else if (tries === PATIENCE.length && still >= PATIENCE[PATIENCE.length - 1]) {
      still = 0;
      tries = 0;
      onDead();
    }
  }, CHECK_MS);
  v.addEventListener("progress", alive);
  return () => {
    window.clearInterval(timer);
    v.removeEventListener("progress", alive);
  };
}
