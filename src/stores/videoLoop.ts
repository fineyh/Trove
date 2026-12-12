import { create } from "zustand";
import { getUiPrefs, setUiPref } from "../ipc/client";

/** Whether videos start over at the end (ADR-067). Remembered in `ui.json`,
 *  like the info panel; a player window reads it when it opens and then keeps
 *  its own copy. Off by default. */
interface VideoLoopState {
  on: boolean;
  loaded: boolean;
  load: () => void;
  toggle: () => void;
}

export const useVideoLoopStore = create<VideoLoopState>((set, get) => ({
  on: false,
  loaded: false,
  load: () => {
    if (get().loaded) return;
    set({ loaded: true });
    const before = get();
    void getUiPrefs()
      // Already toggled while this was on its way: that wins.
      .then((p) => {
        if (get() === before) set({ on: p.videoLoop });
      })
      .catch(() => {});
  },
  toggle: () => {
    const on = !get().on;
    set({ on });
    void setUiPref("video_loop", on ? "on" : "off").catch(() => {});
  },
}));
