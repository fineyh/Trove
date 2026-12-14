// One recording at a time, playing on while the user looks elsewhere.
import { useSyncExternalStore } from "react";
import { messageTitle } from "../lib/media";
import type { Message } from "../types";
import { mediaSrc } from "./api";

export interface AudioState {
  /** `<space>/<message>` of what is loaded. */
  key: string | null;
  title: string;
  playing: boolean;
  posMs: number;
  durationMs: number | null;
  /** This phone can't play it. */
  failed: boolean;
}

const IDLE: AudioState = { key: null, title: "", playing: false, posMs: 0, durationMs: null, failed: false };
let state = IDLE;
const listeners = new Set<() => void>();

function set(next: Partial<AudioState>): void {
  state = { ...state, ...next };
  listeners.forEach((fn) => fn());
}

let el: HTMLAudioElement | null = null;
function element(): HTMLAudioElement {
  if (el) return el;
  const a = (el = new Audio());
  a.addEventListener("play", () => set({ playing: true }));
  a.addEventListener("pause", () => set({ playing: false }));
  a.addEventListener("timeupdate", () => set({ posMs: a.currentTime * 1000 }));
  a.addEventListener("durationchange", () => {
    if (Number.isFinite(a.duration)) set({ durationMs: a.duration * 1000 });
  });
  a.addEventListener("ended", () => set({ playing: false, posMs: 0 }));
  a.addEventListener("error", () => {
    if (state.key) set({ playing: false, failed: true });
  });
  return a;
}

export const audioKey = (lib: string, m: Message) => `${lib}/${m.id}`;

/** Play or pause this recording, or jump to `at` (0–1) and play. */
export function playAudio(lib: string, m: Message, at?: number): void {
  const a = element();
  const key = audioKey(lib, m);
  if (state.key !== key || state.failed) {
    state = IDLE;
    set({ key, title: messageTitle(m), durationMs: m.media!.durationMs });
    a.src = mediaSrc(lib, m.media!.id);
  } else if (at === undefined && !a.paused) {
    a.pause();
    return;
  }
  if (at !== undefined && state.durationMs) {
    a.currentTime = (at * state.durationMs) / 1000;
    set({ posMs: at * state.durationMs });
  }
  void a.play().catch(() => {});
}

export function toggleAudio(): void {
  const a = element();
  if (a.paused) void a.play().catch(() => {});
  else a.pause();
}

export const pauseAudio = () => el?.pause();

export function stopAudio(): void {
  if (!el || state.key === null) return;
  state = IDLE;
  el.pause();
  el.removeAttribute("src");
  el.load();
  set(IDLE);
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const useAudio = (): AudioState => useSyncExternalStore(subscribe, () => state);

/** Only whether one is loaded, not every step of its progress. */
export const useAudioLoaded = (): boolean => useSyncExternalStore(subscribe, () => state.key !== null);
