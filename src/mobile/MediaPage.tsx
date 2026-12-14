import { ChevronLeft, FileQuestion, ImageIcon, Music, Play, VideoIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatDuration, isImageMedia } from "../lib/media";
import type { Conversation, MediaPayload, Message } from "../types";
import * as api from "./api";
import { back, open, replace } from "./route";
import { Viewer } from "./Viewer";

interface Props {
  lib: string;
  conv: Conversation;
  /** Message open in the viewer. */
  msg: number | null;
  /** The computer said no: locked, removed, or out of reach. */
  onDenied: () => void;
}

/** A conversation's pictures and videos, newest first. */
export function MediaPage({ lib, conv, msg, onDenied }: Props) {
  const [items, setItems] = useState<Message[]>([]);
  const [more, setMore] = useState(true);
  const busy = useRef(false);

  const loadMore = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const page = await api.listMedia(lib, conv.id, items[items.length - 1]);
      setItems((old) => {
        const seen = new Set(old.map((m) => m.id));
        return [...old, ...page.items.reverse().filter((m) => !seen.has(m.id))];
      });
      setMore(page.more);
    } catch {
      setMore(false);
      onDenied();
    } finally {
      busy.current = false;
    }
  }, [lib, conv.id, items, onDenied]);

  // Runs again after every page, so a first page shorter than the screen
  // doesn't leave the sentinel in view with nothing happening.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!more || !sentinel.current) return;
    const io = new IntersectionObserver((e) => e[0].isIntersecting && void loadMore(), { rootMargin: "600px" });
    io.observe(sentinel.current);
    return () => io.disconnect();
  }, [more, loadMore]);

  const viewable = items.filter((m) => m.media && (isImageMedia(m.media) || m.media.kind === "video"));
  const index = msg === null ? -1 : viewable.findIndex((m) => m.id === msg);

  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-1 pl-1 pr-4">
        <button
          type="button"
          aria-label="返回"
          className="flex h-11 w-11 items-center justify-center"
          onClick={() => back({ conv: null, msg: null })}
        >
          <ChevronLeft size={24} />
        </button>
        <span className="truncate text-base font-semibold">{conv.name}</span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
        <div className="grid grid-cols-3 gap-0.5">
          {items.map((m) => m.media && <Cell key={m.id} lib={lib} media={m.media} onOpen={() => open({ conv: conv.id, msg: m.id })} />)}
        </div>
        {more && <div ref={sentinel} className="h-12" />}
        {!more && items.length === 0 && <p className="p-8 text-center text-base text-app-muted">没有图片或视频</p>}
      </div>
      {index >= 0 && (
        <Viewer
          lib={lib}
          items={viewable}
          index={index}
          onMove={(i) => {
            replace({ conv: conv.id, msg: viewable[i].id });
            if (more && i > viewable.length - 5) void loadMore();
          }}
          onClose={() => back({ conv: conv.id, msg: null })}
          onFailed={onDenied}
        />
      )}
    </>
  );
}

function Cell({ lib, media, onOpen }: { lib: string; media: MediaPayload; onOpen: () => void }) {
  const isImage = isImageMedia(media);
  const isVideo = media.kind === "video";
  const Icon = isImage ? ImageIcon : isVideo ? VideoIcon : media.kind === "audio" ? Music : FileQuestion;
  return (
    <button
      type="button"
      aria-label={media.name}
      disabled={!isImage && !isVideo}
      onClick={onOpen}
      className="relative flex aspect-square items-center justify-center overflow-hidden bg-app-subtle text-app-muted"
    >
      {media.hasThumb ? (
        <img src={api.thumbSrc(lib, media.id)} alt="" loading="lazy" className="h-full w-full object-cover" />
      ) : (
        <Icon size={24} />
      )}
      {isVideo && (
        <span className="absolute bottom-1 right-1 flex items-center gap-0.5 rounded-sm bg-black/55 px-1 text-2xs text-white">
          <Play size={9} fill="currentColor" />
          {media.durationMs ? formatDuration(media.durationMs) : ""}
        </span>
      )}
    </button>
  );
}
