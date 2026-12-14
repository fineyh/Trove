import { X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/cn";
import { viewerTime } from "../lib/datetime";
import { isImageMedia } from "../lib/media";
import type { MediaPayload, Message } from "../types";
import * as api from "./api";
import { pauseAudio } from "./audio";
import { IconBtn, Spinner } from "./parts";
import { player } from "./player";
import { isAnimated } from "./route";
import { SLIDE_GAP, Stage } from "./stage";
import { coverTheme } from "./theme";
import { Caption, VideoControls } from "./VideoControls";

interface Props {
  lib: string;
  items: readonly Message[];
  index: number;
  /** The same picture on the page underneath. */
  originOf: (id: number) => HTMLElement | null;
  onMove: (index: number) => void;
  onClose: () => void;
  /** Something didn't load: check whether we are still let in. */
  onFailed: () => void;
}

/** The bars leave a playing video alone after this long. */
const BARS_MS = 2800;

/** Fullscreen. The item on screen loads its picture or video; the ones next
 *  to it show their thumbnails. */
export function Viewer({ lib, items, index, originOf, onMove, onClose, onFailed }: Props) {
  const current = items[index];
  const media = current.media!;

  const root = useRef<HTMLDivElement>(null);
  const touch = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const shade = useRef<HTMLDivElement>(null);
  const chrome = useRef<HTMLDivElement>(null);
  const contents = useRef(new Map<number, HTMLElement>());

  const [bars, setBars] = useState(true);
  const [held, setHeld] = useState(false);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [tapped] = useState(isAnimated);
  /** Opened by tapping it, so a video starts right away. Only that once. */
  const [autoPlay, setAutoPlay] = useState(tapped ? current.id : null);

  const live = useRef({ items, index, id: current.id, originOf, onMove, onClose });
  live.current = { items, index, id: current.id, originOf, onMove, onClose };
  const swiped = useRef<1 | -1 | 0>(0);

  // While a picture flies, it isn't on the page at the same time.
  const hidden = useRef<HTMLElement | null>(null);
  const showOrigin = useCallback(() => {
    if (hidden.current) hidden.current.style.opacity = "";
    hidden.current = null;
  }, []);
  const takeOrigin = useCallback(() => {
    showOrigin();
    const el = live.current.originOf(live.current.id);
    if (!el) return null;
    hidden.current = el;
    el.style.opacity = "0";
    return { rect: el.getBoundingClientRect(), radius: parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0 };
  }, [showOrigin]);

  const [stage] = useState(
    () =>
      new Stage({
        strip: () => strip.current,
        content: () => contents.current.get(live.current.id) ?? null,
        shade: () => shade.current,
        chrome: () => chrome.current,
        canPage: (dir) => live.current.items[live.current.index + dir] !== undefined,
        page: (dir) => {
          const { items, index, onMove } = live.current;
          if (!items[index + dir]) return;
          swiped.current = dir;
          onMove(index + dir);
        },
        tap: () => setBars((b) => !b),
        lifted: () => void takeOrigin(),
        origin: takeOrigin,
        closed: () => live.current.onClose(),
      }),
  );

  useLayoutEffect(() => {
    if (tapped) stage.openFrom(takeOrigin());
    coverTheme(true);
    const onResize = () => stage.reset();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      stage.dispose();
      showOrigin();
      coverTheme(false);
    };
  }, [stage, tapped, takeOrigin, showOrigin]);

  const shownId = useRef(current.id);
  useLayoutEffect(() => {
    if (shownId.current === current.id) return;
    stage.changed(swiped.current, contents.current.get(shownId.current) ?? null);
    shownId.current = current.id;
    swiped.current = 0;
    setAutoPlay(null);
    showOrigin();
  }, [current.id, stage, showOrigin]);

  useEffect(() => {
    const el = touch.current!;
    const on: Record<string, (e: PointerEvent) => void> = {
      pointerdown: (e) => {
        el.setPointerCapture(e.pointerId);
        stage.down(e);
      },
      pointermove: (e) => stage.move(e),
      pointerup: (e) => stage.up(e),
      pointercancel: (e) => stage.up(e, true),
    };
    const names = Object.keys(on) as "pointerdown"[];
    names.forEach((n) => el.addEventListener(n, on[n]));
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") stage.close();
      else if (e.key === "ArrowRight") stage.page(1);
      else if (e.key === "ArrowLeft") stage.page(-1);
    };
    window.addEventListener("keydown", key);
    return () => {
      names.forEach((n) => el.removeEventListener(n, on[n]));
      window.removeEventListener("keydown", key);
    };
  }, [stage]);

  useEffect(() => {
    if (!video) {
      setPlaying(false);
      return;
    }
    const on = () => {
      setPlaying(!video.paused && !video.ended);
      if (!video.paused) pauseAudio();
      if (video.ended) setBars(true);
    };
    on();
    const names = ["play", "pause", "ended"];
    names.forEach((n) => video.addEventListener(n, on));
    return () => names.forEach((n) => video.removeEventListener(n, on));
  }, [video]);
  useEffect(() => {
    if (!playing || !bars || held) return;
    const t = window.setTimeout(() => setBars(false), BARS_MS);
    return () => window.clearTimeout(t);
  }, [playing, bars, held]);

  const when = viewerTime({ takenAt: media.takenAt, takenOffset: media.takenOffset, createdAt: current.createdAt });
  const caption = current.caption?.trim() || null;

  return createPortal(
    <div
      ref={root}
      role="dialog"
      aria-label="查看"
      className="dark fixed inset-0 z-50 select-none overflow-hidden text-white"
    >
      <div ref={shade} className="absolute inset-0 bg-black" />
      <div ref={touch} className="absolute inset-0 touch-none">
        <div ref={strip} className="absolute inset-0">
          {[index - 1, index, index + 1]
            .filter((i) => items[i])
            .map((i) => (
              <div
                key={items[i].id}
                className="absolute inset-0"
                style={{ transform: `translateX(calc(${i - index} * (100% + ${SLIDE_GAP}px)))` }}
              >
                <Slide
                  lib={lib}
                  media={items[i].media!}
                  active={i === index}
                  autoPlay={items[i].id === autoPlay}
                  contentRef={(el) => {
                    if (el) contents.current.set(items[i].id, el);
                    else contents.current.delete(items[i].id);
                  }}
                  onVideo={setVideo}
                  onFailed={onFailed}
                />
              </div>
            ))}
        </div>
      </div>

      <div ref={chrome} className="pointer-events-none absolute inset-0">
        {video ? (
          <VideoControls
            key={current.id}
            video={video}
            durationMs={media.durationMs}
            visible={bars}
            caption={caption}
            root={() => root.current}
            onHold={setHeld}
          />
        ) : (
          caption && (
            <div
              className={cn(
                "absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent pb-[calc(var(--safe-bottom)+14px)] pt-12 transition-opacity duration-slow [&>*]:mx-auto [&>*]:max-w-[760px]",
                !bars && "opacity-0",
              )}
            >
              <Caption text={caption} />
            </div>
          )
        )}
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex items-center bg-gradient-to-b from-black/60 to-transparent pb-8 pl-[calc(var(--safe-x)+4px)] pr-4 pt-[calc(var(--safe-top)+4px)] transition-opacity duration-slow",
            !bars && "opacity-0",
          )}
        >
          <IconBtn label="关闭" onClick={() => stage.close()} className={cn(bars && "pointer-events-auto")}>
            <X size={26} />
          </IconBtn>
          <div className="min-w-0 pl-1">
            <p className="truncate text-base font-semibold leading-5">{when.date}</p>
            <p className="truncate text-xs text-white/75">{when.time}</p>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ─── one item ───────────────────────────────────────────────────────────────

interface SlideProps {
  lib: string;
  media: MediaPayload;
  active: boolean;
  autoPlay: boolean;
  contentRef: (el: HTMLElement | null) => void;
  onVideo: (v: HTMLVideoElement | null) => void;
  onFailed: () => void;
}
type InnerProps = SlideProps & { onShape: (w: number, h: number) => void };

const FILL = "absolute inset-0 h-full w-full object-contain";

/** The picture's own box, as large as the screen allows. Zooming, and the
 *  way back to the page, work on the box, so there are no black edges. */
function Slide(p: SlideProps) {
  const { media, contentRef } = p;
  const [shape, setShape] = useState(media.width && media.height ? media.width / media.height : null);
  const onShape = useCallback((w: number, h: number) => {
    if (w && h) setShape((old) => (old && Math.abs(old / (w / h) - 1) < 0.02 ? old : w / h));
  }, []);
  const gone = media.status === "offline" ? "离线" : media.status === "missing" ? "缺失" : null;
  const inner = { ...p, onShape };
  return (
    <div className="flex h-full w-full items-center justify-center">
      <div
        ref={contentRef}
        className={cn("relative shrink-0", isImageMedia(media) && "will-change-transform")}
        style={
          shape
            ? { aspectRatio: String(shape), width: `min(100%, calc(100dvh * ${shape}))` }
            : { width: "100%", height: "100%" }
        }
      >
        {gone ? <Failed {...inner} text={gone} /> : isImageMedia(media) ? <Photo {...inner} /> : <Video {...inner} />}
      </div>
    </div>
  );
}

function Thumb({ lib, media, onShape }: InnerProps) {
  if (!media.hasThumb) return null;
  return (
    <img
      src={api.thumbSrc(lib, media.id)}
      alt=""
      draggable={false}
      className={FILL}
      onLoad={(e) => onShape(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)}
    />
  );
}

function Failed({ text, ...p }: InnerProps & { text: string }) {
  return (
    <>
      <Thumb {...p} />
      <div className="absolute inset-0 flex items-center justify-center">
        <span className="glass rounded-full px-4 py-2 text-base">{text}</span>
      </div>
    </>
  );
}

function Photo(p: InnerProps) {
  const { lib, media, active, onFailed, onShape } = p;
  // Once loaded it stays while this slide is near, so going back is instant.
  const [wanted, setWanted] = useState(active);
  const [shown, setShown] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (active) setWanted(true);
  }, [active]);

  if (failed) return <Failed {...p} text="无法显示" />;
  return (
    <>
      {!shown && <Thumb {...p} />}
      {wanted && (
        <img
          src={api.previewSrc(lib, media.id)}
          alt=""
          draggable={false}
          className={FILL}
          onLoad={(e) => {
            onShape(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight);
            setShown(true);
          }}
          onError={() => {
            setFailed(true);
            onFailed();
          }}
        />
      )}
      {wanted && !shown && <Spinner size={30} className="absolute inset-0" />}
    </>
  );
}

/** MediaError codes, in words. 4 is also what a 404 looks like. A broken
 *  connection (2) is the controls' business: it can be tried again. */
const VIDEO_ERRORS: Record<number, string> = {
  3: "此设备无法解码该视频",
  4: "此设备无法播放该格式",
};

function Video(p: InnerProps) {
  const { lib, media, active, autoPlay, onVideo, onFailed, onShape } = p;
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  const plays = useRef(autoPlay);
  plays.current = autoPlay;

  useEffect(() => {
    if (!active) return;
    const v = player();
    let tries = 0;
    const onStarted = () => setStarted(true);
    const onTime = () => v.currentTime > 0 && setStarted(true);
    const onSize = () => onShape(v.videoWidth, v.videoHeight);
    const onError = () => {
      const code = v.error?.code;
      if (!code || !v.getAttribute("src")) return;
      onFailed();
      if (code === 2) return;
      // Also what an iPhone says when the first bytes didn't arrive.
      if (code === 4 && v.readyState === 0 && tries++ === 0) {
        const wanted = !v.paused;
        v.load();
        if (wanted) void v.play().catch(() => {});
        return;
      }
      setError(VIDEO_ERRORS[code] ?? `无法播放（${code}）`);
    };
    v.className = FILL;
    holder.current!.append(v);
    v.addEventListener("playing", onStarted);
    v.addEventListener("seeked", onStarted);
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("loadedmetadata", onSize);
    v.addEventListener("error", onError);
    v.src = api.mediaSrc(lib, media.id);
    onVideo(v);
    if (plays.current) void v.play().catch(() => {});
    return () => {
      v.removeEventListener("playing", onStarted);
      v.removeEventListener("seeked", onStarted);
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("loadedmetadata", onSize);
      v.removeEventListener("error", onError);
      onVideo(null);
      setStarted(false);
      // Without an address it also lets go of the connection.
      v.pause();
      v.removeAttribute("src");
      v.load();
      v.remove();
    };
  }, [active, lib, media.id, onVideo, onFailed, onShape]);
  useEffect(() => {
    if (error) onVideo(null);
  }, [error, onVideo]);

  return (
    <>
      <div ref={holder} className={cn("absolute inset-0", error && "invisible")} />
      {/* Over the video until it has a picture of its own. */}
      {error ? <Failed {...p} text={error} /> : !started && <Thumb {...p} />}
    </>
  );
}
