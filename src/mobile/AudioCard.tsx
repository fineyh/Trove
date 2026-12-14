import { Pause, Play, X } from "lucide-react";
import { useMemo, useRef } from "react";
import { cn } from "../lib/cn";
import { formatDuration, messageTitle } from "../lib/media";
import { bars } from "../lib/waveform";
import type { Message } from "../types";
import { audioKey, playAudio, stopAudio, toggleAudio, useAudio } from "./audio";
import { IconBtn } from "./parts";

const BARS = 40;

export function AudioCard({ lib, message }: { lib: string; message: Message }) {
  const media = message.media!;
  const audio = useAudio();
  const current = audio.key === audioKey(lib, message);
  const playing = current && audio.playing;
  const duration = (current && audio.durationMs) || media.durationMs;
  const progress = current && duration ? audio.posMs / duration : 0;
  const values = useMemo(() => bars(media.peaks, BARS), [media.peaks]);
  const wave = useRef<HTMLDivElement>(null);

  return (
    <div className="flex w-[290px] max-w-full items-center gap-3 rounded-[18px] bg-app-panel p-3 pr-4 shadow-sm ring-1 ring-app-border/70">
      <button
        type="button"
        aria-label={playing ? "暂停" : "播放"}
        onClick={() => playAudio(lib, message)}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-app-accent text-app-on-accent transition-transform duration-fast active:scale-95"
      >
        {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" className="ml-0.5" />}
      </button>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div
          ref={wave}
          role="slider"
          aria-label="进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
          tabIndex={-1}
          onClick={(e) => {
            const r = wave.current!.getBoundingClientRect();
            playAudio(lib, message, Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
          }}
          className="flex h-8 items-center gap-[2px]"
        >
          {values.map((v, i) => (
            <span
              key={i}
              className={cn("flex-1 rounded-full", (i + 0.5) / BARS <= progress ? "bg-app-accent" : "bg-app-secondary/30")}
              style={{ height: Math.max(3, Math.round(v * 30)) }}
            />
          ))}
        </div>
        <div className="flex gap-2 text-xs text-app-muted">
          {duration !== null && <span className="shrink-0">{formatDuration(current ? audio.posMs : duration)}</span>}
          <span className="min-w-0 truncate">{current && audio.failed ? "无法播放此格式" : messageTitle(message)}</span>
        </div>
      </div>
    </div>
  );
}

/** Stays at the bottom of every page while a recording is loaded. */
export function MiniPlayer() {
  const audio = useAudio();
  if (audio.key === null) return null;
  const progress = audio.durationMs ? Math.min(1, audio.posMs / audio.durationMs) : 0;
  return (
    <div className="rise absolute inset-x-3 bottom-[calc(var(--safe-bottom)+10px)] z-30 mx-auto flex h-14 max-w-[480px] items-center overflow-hidden rounded-[18px] bg-app-panel/85 pl-1.5 pr-1 shadow-lg ring-1 ring-app-border/70 backdrop-blur-xl">
      <IconBtn label={audio.playing ? "暂停" : "播放"} onClick={toggleAudio} className="text-app-accent">
        {audio.playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" className="ml-0.5" />}
      </IconBtn>
      <span className="min-w-0 flex-1 truncate pl-1 text-base font-medium">{audio.title}</span>
      <span className="shrink-0 pl-3 text-xs text-app-muted">
        {audio.failed
          ? "无法播放"
          : `${formatDuration(audio.posMs)}${audio.durationMs ? ` / ${formatDuration(audio.durationMs)}` : ""}`}
      </span>
      <IconBtn label="关闭" onClick={stopAudio} className="text-app-muted">
        <X size={18} />
      </IconBtn>
      <span className="absolute bottom-0 left-0 h-[2px] w-full origin-left bg-app-accent" style={{ transform: `scaleX(${progress})` }} />
    </div>
  );
}
