import { Maximize, Pause, Play, Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { cn } from "../lib/cn";
import { formatDuration } from "../lib/media";
import { clamp } from "./motion";
import { IconBtn, Spinner } from "./parts";
import { revive, watch } from "./player";

interface VideoState {
  playing: boolean;
  waiting: boolean;
  muted: boolean;
  posMs: number;
  durationMs: number;
}

const EVENTS = [
  "play",
  "pause",
  "playing",
  "waiting",
  "canplay",
  "ended",
  "timeupdate",
  "seeked",
  "durationchange",
  "volumechange",
];

const read = (v: HTMLVideoElement, fallbackMs: number): VideoState => ({
  playing: !v.paused && !v.ended,
  waiting: !v.paused && !v.ended && v.readyState < 3,
  muted: v.muted,
  posMs: v.currentTime * 1000,
  durationMs: Number.isFinite(v.duration) ? v.duration * 1000 : fallbackMs,
});

function useVideo(v: HTMLVideoElement, fallbackMs: number): VideoState {
  const [state, setState] = useState(() => read(v, fallbackMs));
  useEffect(() => {
    const on = () => setState(read(v, fallbackMs));
    EVENTS.forEach((e) => v.addEventListener(e, on));
    on();
    return () => EVENTS.forEach((e) => v.removeEventListener(e, on));
  }, [v, fallbackMs]);
  return state;
}

const STILL_MS = 300;

/** Should be playing, but the time stands still. An iPhone collects data
 *  before it starts and says it is playing all the while. */
function useStill(v: HTMLVideoElement, playing: boolean): boolean {
  const [still, setStill] = useState(false);
  useEffect(() => {
    if (!playing) return;
    let at = v.currentTime;
    const timer = window.setInterval(() => {
      setStill(v.currentTime === at);
      at = v.currentTime;
    }, STILL_MS);
    return () => {
      window.clearInterval(timer);
      setStill(false);
    };
  }, [v, playing]);
  return still;
}

/** iPhones only give the whole screen to the video itself. */
type IosVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

function toggleFullscreen(v: IosVideo, root: HTMLElement | null): void {
  if (document.fullscreenElement) {
    void document.exitFullscreen();
  } else if (root?.requestFullscreen) {
    void root
      .requestFullscreen()
      .then(() => {
        const o = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
        return v.videoWidth > v.videoHeight ? o.lock?.("landscape") : undefined;
      })
      .catch(() => {});
  } else {
    v.webkitEnterFullscreen?.();
  }
}

interface Props {
  video: HTMLVideoElement;
  durationMs: number | null;
  /** The bars are showing. */
  visible: boolean;
  caption: string | null;
  root: () => HTMLElement | null;
  /** A finger is on the bar: keep it up. */
  onHold: (on: boolean) => void;
}

export function VideoControls({ video: v, durationMs, visible, caption, root, onHold }: Props) {
  const s = useVideo(v, durationMs ?? 0);
  const still = useStill(v, s.playing);
  /** 0–1 while a finger is on the bar. */
  const [scrub, setScrub] = useState<number | null>(null);
  /** Gave up on the connection; playing starts over. */
  const [dead, setDead] = useState(false);
  const resume = useRef(false);
  const want = useRef<number | null>(null);
  const track = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const knob = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDead = () => {
      v.pause();
      setDead(true);
    };
    const onError = () => v.error?.code === 2 && onDead();
    const stop = watch(v, onDead);
    v.addEventListener("error", onError);
    return () => {
      stop();
      v.removeEventListener("error", onError);
    };
  }, [v]);

  // Over Wi-Fi a seek takes a moment: ask for the next place only once the
  // last one is there, and then for the newest.
  useEffect(() => {
    const next = () => {
      if (want.current === null) return;
      v.currentTime = want.current;
      want.current = null;
    };
    v.addEventListener("seeked", next);
    return () => v.removeEventListener("seeked", next);
  }, [v]);
  const seek = (seconds: number) => {
    if (v.seeking) want.current = seconds;
    else v.currentTime = seconds;
  };

  // The bar moves with the picture, not four times a second.
  useEffect(() => {
    let frame = 0;
    const draw = () => {
      const at = s.durationMs ? clamp(scrub ?? (v.currentTime * 1000) / s.durationMs, 0, 1) : 0;
      if (fill.current) fill.current.style.transform = `scaleX(${at})`;
      if (knob.current) knob.current.style.left = `${at * 100}%`;
      if (s.playing && scrub === null) frame = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [v, s.playing, s.posMs, s.durationMs, scrub]);

  const scrubTo = (e: PointerEvent) => {
    const r = track.current!.getBoundingClientRect();
    const p = clamp((e.clientX - r.left) / r.width, 0, 1);
    setScrub(p);
    seek((p * s.durationMs) / 1000);
  };
  const letGo = () => {
    if (scrub === null) return;
    setScrub(null);
    onHold(false);
    if (resume.current) void v.play().catch(() => {});
  };
  const toggle = () => {
    if (dead) {
      setDead(false);
      revive(v);
    } else if (v.paused || v.ended) void v.play().catch(() => {});
    else v.pause();
  };

  const busy = (s.waiting || still) && scrub === null && !dead;
  const button = scrub === null && !busy && (visible || !s.playing);
  return (
    <>
      <div className="absolute inset-0 flex items-center justify-center">
        {busy && <Spinner size={36} />}
        <button
          type="button"
          aria-label={s.playing ? "暂停" : "播放"}
          onClick={toggle}
          className={cn(
            "glass absolute flex h-[68px] w-[68px] items-center justify-center rounded-full transition-[opacity,transform] duration-slow active:scale-95",
            button ? "pointer-events-auto" : "opacity-0",
          )}
        >
          {s.playing ? <Pause size={28} fill="currentColor" /> : <Play size={28} fill="currentColor" className="ml-1" />}
        </button>
        {dead && <p className="glass absolute mt-32 rounded-full px-4 py-1.5 text-sm">连接中断</p>}
      </div>

      <div
        className={cn(
          "absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent pb-[calc(var(--safe-bottom)+6px)] pt-12 transition-opacity duration-slow [&>*]:mx-auto [&>*]:max-w-[760px]",
          !visible && "opacity-0",
        )}
      >
        {caption && scrub === null && <Caption text={caption} />}
        <div className={cn("px-[calc(var(--safe-x)+20px)]", visible && "pointer-events-auto")}>
          <div
            ref={track}
            role="slider"
            aria-label="进度"
            aria-valuemin={0}
            aria-valuemax={Math.round(s.durationMs / 1000)}
            aria-valuenow={Math.round(s.posMs / 1000)}
            tabIndex={-1}
            className="relative flex h-9 touch-none items-center"
            onPointerDown={(e) => {
              if (!s.durationMs) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              resume.current = s.playing;
              v.pause();
              onHold(true);
              scrubTo(e);
            }}
            onPointerMove={(e) => scrub !== null && scrubTo(e)}
            onPointerUp={letGo}
            onPointerCancel={letGo}
          >
            <div
              className={cn(
                "w-full overflow-hidden rounded-full bg-white/30 transition-[height] duration-fast",
                scrub === null ? "h-1" : "h-2",
              )}
            >
              <div ref={fill} className="h-full origin-left bg-white" />
            </div>
            <div
              ref={knob}
              className={cn(
                "absolute -ml-2 h-4 w-4 rounded-full bg-white shadow transition-transform duration-fast",
                scrub !== null && "scale-125",
              )}
            />
          </div>
          <div className="-mr-2.5 flex h-11 items-center">
            <span className="flex-1 text-sm tabular-nums text-white/90">
              {formatDuration(scrub === null ? s.posMs : scrub * s.durationMs)} / {formatDuration(s.durationMs)}
            </span>
            <IconBtn label={s.muted ? "取消静音" : "静音"} onClick={() => void (v.muted = !v.muted)}>
              {s.muted ? <VolumeX size={21} /> : <Volume2 size={21} />}
            </IconBtn>
            <IconBtn label="全屏" onClick={() => toggleFullscreen(v, root())}>
              <Maximize size={20} />
            </IconBtn>
          </div>
        </div>
      </div>
    </>
  );
}

export function Caption({ text }: { text: string }) {
  return <p className="line-clamp-4 whitespace-pre-wrap break-words px-[calc(var(--safe-x)+20px)] pb-2 text-base text-white/95">{text}</p>;
}
