import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatBytes, isImageMedia } from "../lib/media";
import type { MediaPayload, Message } from "../types";
import * as api from "./api";

interface Props {
  lib: string;
  items: Message[];
  index: number;
  onMove: (index: number) => void;
  onClose: () => void;
  /** Something didn't load: check whether we are still let in. */
  onFailed: () => void;
}

/** Fullscreen, swiped sideways with the browser's own scroll snapping. Only
 *  the item on screen loads its picture or video; its neighbours show their
 *  thumbnails, the rest are empty slides. */
export function Viewer({ lib, items, index, onMove, onClose, onFailed }: Props) {
  const strip = useRef<HTMLDivElement>(null);
  const settle = useRef(0);

  const toIndex = useRef(index);
  toIndex.current = index;
  useLayoutEffect(() => {
    const jump = () => {
      const el = strip.current;
      if (el) el.scrollLeft = toIndex.current * el.clientWidth;
    };
    jump();
    // Turning the phone changes the slides' width.
    window.addEventListener("resize", jump);
    return () => {
      window.removeEventListener("resize", jump);
      window.clearTimeout(settle.current);
    };
  }, []);

  const onScroll = () => {
    window.clearTimeout(settle.current);
    settle.current = window.setTimeout(() => {
      const el = strip.current;
      if (!el) return;
      const i = Math.round(el.scrollLeft / el.clientWidth);
      if (i !== toIndex.current && items[i]) onMove(i);
    }, 80);
  };

  const current = items[index].media!;
  return (
    <div className="dark fixed inset-0 z-10 bg-black text-white">
      <div
        ref={strip}
        onScroll={onScroll}
        className="flex h-full snap-x snap-mandatory overflow-x-auto overflow-y-hidden [scrollbar-width:none]"
      >
        {items.map((m, i) => (
          <div key={m.id} className="relative h-full w-full shrink-0 snap-center snap-always">
            {Math.abs(i - index) <= 1 && (
              <Slide lib={lib} media={m.media!} active={i === index} onFailed={onFailed} />
            )}
          </div>
        ))}
      </div>
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start gap-3 bg-gradient-to-b from-black/60 to-transparent pb-6 pl-4 pt-[env(safe-area-inset-top)]">
        <div className="min-w-0 flex-1 truncate pt-3.5 text-xs leading-4 text-white/80">
          {current.ext.toUpperCase()} · {formatBytes(current.sizeBytes)}
        </div>
        <button
          type="button"
          aria-label="关闭"
          onClick={onClose}
          className="pointer-events-auto flex h-11 w-11 items-center justify-center"
        >
          <X size={24} />
        </button>
      </div>
    </div>
  );
}

interface SlideProps {
  lib: string;
  media: MediaPayload;
  active: boolean;
  onFailed: () => void;
}

const FILL = "absolute inset-0 h-full w-full object-contain";

function Slide(p: SlideProps) {
  const { media } = p;
  if (media.status !== "ok") {
    return <Failed {...p} text={media.status === "offline" ? "离线" : "缺失"} />;
  }
  return isImageMedia(media) ? <Photo {...p} /> : <Video {...p} />;
}

function Thumb({ lib, media }: { lib: string; media: MediaPayload }) {
  return media.hasThumb ? <img src={api.thumbSrc(lib, media.id)} alt="" className={FILL} /> : null;
}

function Failed({ lib, media, text }: { lib: string; media: MediaPayload; text: string }) {
  return (
    <>
      <Thumb lib={lib} media={media} />
      <div className="absolute inset-0 flex items-center justify-center">
        <span className="rounded-lg bg-black/70 px-3 py-1.5 text-base">{text}</span>
      </div>
    </>
  );
}

function Photo(p: SlideProps) {
  const { lib, media, active, onFailed } = p;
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
      {!shown && <Thumb lib={lib} media={media} />}
      {wanted && (
        <img
          src={api.previewSrc(lib, media.id)}
          alt=""
          className={FILL}
          onLoad={() => setShown(true)}
          onError={() => {
            setFailed(true);
            onFailed();
          }}
        />
      )}
    </>
  );
}

/** MediaError codes, in words. 4 is also what a 404 looks like. */
const VIDEO_ERRORS: Record<number, string> = {
  2: "连接中断",
  3: "手机无法解码此视频",
  4: "手机无法播放此格式",
};

function Video(p: SlideProps) {
  const { lib, media, active, onFailed } = p;
  const [error, setError] = useState<string | null>(null);
  // Swiping away unmounts the player; leave the connection closed behind it.
  const el = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!active) return;
    const v = el.current;
    return () => {
      if (!v) return;
      v.pause();
      v.removeAttribute("src");
      v.load();
    };
  }, [active]);

  if (!active) return <Thumb lib={lib} media={media} />;
  if (error) return <Failed {...p} text={error} />;

  return (
    <video
      ref={el}
      src={api.mediaSrc(lib, media.id)}
      poster={media.hasThumb ? api.thumbSrc(lib, media.id) : undefined}
      className={FILL}
      controls
      playsInline
      preload="metadata"
      onError={(e) => {
        const code = e.currentTarget.error?.code ?? 4;
        setError(VIDEO_ERRORS[code] ?? `播放失败（${code}）`);
        onFailed();
      }}
    />
  );
}
