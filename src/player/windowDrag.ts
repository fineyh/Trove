import { getCurrentWindow } from "@tauri-apps/api/window";
import type { PointerEvent as ReactPointerEvent } from "react";
import { DRAG_SLOP_PX } from "../lib/useViewerTransform";

/**
 * Press on the picture (or the bars around it) and drag: the window moves
 * (ADR-066). For `onPointerDown` on the player's stage, while not zoomed in.
 */
export function dragWindowFromStage(e: ReactPointerEvent<HTMLElement>): void {
  if (e.button !== 0 || e.pointerType !== "mouse" || document.fullscreenElement) return;
  // The control bar sits inside the stage but keeps its own gestures.
  if (e.target instanceof Element && e.target.closest("[data-viewer-chrome], button")) return;

  const { clientX, clientY } = e;
  const stop = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
  };
  const onMove = (ev: PointerEvent) => {
    // Released where we couldn't see it.
    if (!(ev.buttons & 1)) return stop();
    if (Math.hypot(ev.clientX - clientX, ev.clientY - clientY) < DRAG_SLOP_PX) return;
    stop();
    ignoreClickOfThisPress();
    void getCurrentWindow().startDragging().catch(() => {});
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", stop);
  window.addEventListener("pointercancel", stop);
}

/** The OS drag loop usually eats the release, so a `click` may or may not
 *  follow. Drop it if it does (it would toggle playback); the next press ends
 *  the wait, so a real click is never lost. */
function ignoreClickOfThisPress(): void {
  const done = () => {
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("pointerdown", done, true);
  };
  const onClick = (e: MouseEvent) => {
    // A keyboard click on a button is not from this press.
    if (e.detail === 0) return;
    e.stopPropagation();
    e.preventDefault();
    done();
  };
  window.addEventListener("click", onClick, true);
  window.addEventListener("pointerdown", done, true);
}
