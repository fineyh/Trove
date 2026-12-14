import { ChevronDown, CloudOff, File as FileIcon, ImageOff, Play } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { cn } from "../lib/cn";
import { TIME_GAP_MS, formatDayDivider, formatMessageTime, isSameDay } from "../lib/datetime";
import { formatBytes, isImageMedia, kindLabel, messageTitle } from "../lib/media";
import type { MediaPayload, Message } from "../types";
import { AudioCard } from "./AudioCard";
import { albumRows, tileRatio } from "./album";
import { Duration, FAR_PX, Spinner, Tile } from "./parts";
import type { Feed } from "./useFeed";

/** Space left and right of the messages. */
const SIDE = 12;
const GAP = 3;
/** Wider screens keep the messages in a column that is easy to follow. */
const COLUMN_MAX = 640;
/** Pictures per block. Counted from the newest, so older pages don't push
 *  the ones on screen around. */
const ALBUM_SIZE = 9;

interface Props {
  lib: string;
  feed: Feed;
  onOpen: (id: number) => void;
}

/** The conversation, newest at the bottom, where it starts. */
export function MessageFeed({ lib, feed, onOpen }: Props) {
  const { items, more, failed, loadOlder } = feed;
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [away, setAway] = useState(false);

  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const days = useMemo(() => byDay(items ?? []), [items]);
  const block = Math.min(width, COLUMN_MAX) - SIDE * 2;

  return (
    <>
      {/* Reversed, so it opens at the newest message and older ones can be
          added above without moving what is on screen. */}
      <div
        ref={scroller}
        onScroll={(e) => setAway(-e.currentTarget.scrollTop > e.currentTarget.clientHeight)}
        className="scroller flex h-full flex-col-reverse"
      >
        <div
          className="mx-auto mb-auto w-full pb-[calc(var(--bottom)+14px)] pt-[calc(var(--header)+4px)]"
          style={{ maxWidth: COLUMN_MAX, paddingLeft: SIDE, paddingRight: SIDE }}
        >
          {items !== null && more && <Older failed={failed} onSeen={loadOlder} tick={items} />}
          {items?.length === 0 && <p className="pt-[30vh] text-center text-app-muted">还没有内容</p>}
          {width > 0 &&
            days.map((d) => (
              <section key={d.key}>
                <div className="pointer-events-none sticky top-[calc(var(--header)+4px)] z-10 flex justify-center pb-0.5 pt-3">
                  <span className="rounded-full bg-app-panel/85 px-3 text-xs font-medium leading-6 text-app-secondary shadow-sm ring-1 ring-app-border/60 backdrop-blur-md">
                    {formatDayDivider(d.ts)}
                  </span>
                </div>
                {d.blocks.map((b, i) =>
                  b.kind === "time" ? (
                    <p key={b.key} className={cn("pb-1.5 text-center text-xs text-app-muted", i === 0 ? "pt-1" : "pt-3")}>
                      {formatMessageTime(b.ts)}
                    </p>
                  ) : b.kind === "album" ? (
                    <Album key={b.key} lib={lib} items={b.items} width={block} onOpen={onOpen} />
                  ) : (
                    <div key={b.key} className="flex py-[3px]">
                      <One lib={lib} message={b.item} width={block} onOpen={onOpen} />
                    </div>
                  ),
                )}
              </section>
            ))}
        </div>
      </div>
      {items === null && !failed && <Spinner className="absolute inset-0 text-app-muted" />}
      <button
        type="button"
        aria-label="回到最新"
        aria-hidden={!away}
        tabIndex={away ? 0 : -1}
        onClick={() => scroller.current?.scrollTo({ top: 0, behavior: "smooth" })}
        className={cn(
          "absolute bottom-[calc(var(--bottom)+16px)] right-4 z-10 flex h-11 w-11 items-center justify-center rounded-full bg-app-panel/90 text-app-secondary shadow-lg ring-1 ring-app-border/70 backdrop-blur-xl transition-[opacity,transform] duration-slow",
          !away && "pointer-events-none translate-y-2 opacity-0",
        )}
      >
        <ChevronDown size={22} />
      </button>
    </>
  );
}

/** Loads the page before, as soon as it comes near. */
export function Older({ failed, onSeen, tick }: { failed: boolean; onSeen: () => void; tick: unknown }) {
  const ref = useRef<HTMLDivElement>(null);
  // Looks again after every page: a short one may leave this in view.
  useEffect(() => {
    if (failed || !ref.current) return;
    const io = new IntersectionObserver((e) => e[0].isIntersecting && onSeen(), { rootMargin: FAR_PX });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [failed, onSeen, tick]);
  return (
    <div ref={ref} className="flex h-12 items-center justify-center text-app-muted">
      {failed ? (
        <button type="button" onClick={onSeen} className="h-11 px-4 text-sm text-app-accent active:opacity-60">
          重试
        </button>
      ) : (
        <Spinner size={18} />
      )}
    </div>
  );
}

// ─── grouping ───────────────────────────────────────────────────────────────

type Block =
  | { kind: "time"; key: string; ts: number }
  | { kind: "one"; key: string; item: Message }
  | { kind: "album"; key: string; items: Message[] };

interface Day {
  key: string;
  ts: number;
  blocks: Block[];
}

/** Can stand in an album: there is a picture of it to show. */
function isTile(m: Message): boolean {
  const x = m.media;
  if (!x || (!isImageMedia(x) && x.kind !== "video")) return false;
  return x.status === "ok" || (x.status === "offline" && x.hasThumb);
}

/** The same grouping as on the desktop: days, a time after a pause, and
 *  pictures in a row taken together. */
function byDay(items: readonly Message[]): Day[] {
  const days: Day[] = [];
  let run: Message[] = [];
  let prev: Message | null = null;

  const flush = () => {
    const blocks = days[days.length - 1]?.blocks;
    for (let end = run.length; end > 0 && blocks; ) {
      // Whole albums at the newer end, what is left over at the older.
      const first = end % ALBUM_SIZE || ALBUM_SIZE;
      const part = run.slice(0, first);
      run = run.slice(first);
      end = run.length;
      const last = part[part.length - 1].id;
      blocks.push(
        part.length === 1 ? { kind: "one", key: `m${last}`, item: part[0] } : { kind: "album", key: `a${last}`, items: part },
      );
    }
    run = [];
  };

  for (const m of items) {
    if (!prev || !isSameDay(prev.createdAt, m.createdAt)) {
      flush();
      const d = new Date(m.createdAt);
      const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      days.push({ key, ts: m.createdAt, blocks: [{ kind: "time", key: `t${key}`, ts: m.createdAt }] });
    } else if (Math.abs(m.createdAt - prev.createdAt) > TIME_GAP_MS) {
      flush();
      days[days.length - 1].blocks.push({ kind: "time", key: `t${m.id}`, ts: m.createdAt });
    }
    if (isTile(m)) run.push(m);
    else {
      flush();
      days[days.length - 1].blocks.push({ kind: "one", key: `m${m.id}`, item: m });
    }
    prev = m;
  }
  flush();
  return days;
}

// ─── blocks ─────────────────────────────────────────────────────────────────

const FRAME = "relative block overflow-hidden bg-app-subtle transition-opacity duration-fast active:opacity-80";

function PictureMarks({ media, single }: { media: MediaPayload; single?: boolean }) {
  return (
    <>
      {media.status === "offline" && (
        <span className="absolute left-1.5 top-1.5 flex h-5 items-center gap-1 rounded-full bg-black/50 px-1.5 text-2xs font-medium text-white">
          <CloudOff size={11} />
          离线
        </span>
      )}
      {media.kind === "video" && (
        <>
          {single && media.status === "ok" && (
            <span className="absolute inset-0 flex items-center justify-center">
              <span className="glass flex h-14 w-14 items-center justify-center rounded-full text-white">
                <Play size={22} fill="currentColor" className="ml-1" />
              </span>
            </span>
          )}
          <Duration media={media} />
        </>
      )}
    </>
  );
}

const Album = memo(function Album({
  lib,
  items,
  width,
  onOpen,
}: {
  lib: string;
  items: Message[];
  width: number;
  onOpen: (id: number) => void;
}) {
  const ratios = items.map((m) => tileRatio(m.media!.width, m.media!.height));
  let next = 0;
  return (
    <div className="py-[3px]">
      <div className="flex flex-col overflow-hidden rounded-[18px]" style={{ width, gap: GAP }}>
        {albumRows(ratios, width, GAP).map((row) => {
          const start = next;
          next += row.count;
          return (
            <div key={items[start].id} className="flex" style={{ height: row.height, gap: GAP }}>
              {items.slice(start, next).map((m, i) => (
                <button
                  key={m.id}
                  type="button"
                  data-msg={m.id}
                  aria-label={messageTitle(m)}
                  onClick={() => onOpen(m.id)}
                  className={cn(FRAME, "min-w-0")}
                  style={{ flex: `${ratios[start + i]} 1 0` }}
                >
                  <Tile lib={lib} media={m.media!} />
                  <PictureMarks media={m.media!} />
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
});

const One = memo(function One({
  lib,
  message,
  width,
  onOpen,
}: {
  lib: string;
  message: Message;
  width: number;
  onOpen: (id: number) => void;
}) {
  const media = message.media;
  if (!media) {
    return (
      <div className="max-w-[86%] select-text whitespace-pre-wrap break-words rounded-[18px] bg-app-accent/10 px-3.5 py-2 text-[16px] leading-6 dark:bg-app-accent/[0.18]">
        {message.caption}
      </div>
    );
  }
  if (isTile(message)) {
    const ratio = media.width && media.height ? Math.min(2.2, Math.max(0.56, media.width / media.height)) : 4 / 3;
    const w = Math.round(Math.min(width * 0.82, (width > 480 ? 420 : 340) * ratio, Math.max(media.width ?? 340, 140)));
    return (
      <button
        type="button"
        data-msg={message.id}
        aria-label={messageTitle(message)}
        onClick={() => onOpen(message.id)}
        className={cn(FRAME, "rounded-[18px]")}
        style={{ width: w, height: Math.round(w / ratio) }}
      >
        <Tile lib={lib} media={media} sharp />
        <PictureMarks media={media} single />
      </button>
    );
  }
  if (media.status === "ok" && media.kind === "audio") return <AudioCard lib={lib} message={message} />;

  const title = messageTitle(message) || kindLabel(media);
  if (media.status === "offline") return <Card tone="warning" icon={<CloudOff size={20} />} title={title} note="离线" />;
  if (media.status === "missing") return <Card tone="danger" icon={<ImageOff size={20} />} title={title} note="缺失" />;
  return (
    <Card
      icon={
        <>
          <FileIcon size={18} />
          {media.ext && <span className="mt-0.5 text-[9px] font-bold uppercase leading-none">{media.ext.slice(0, 4)}</span>}
        </>
      }
      title={title}
      note={formatBytes(media.sizeBytes)}
    />
  );
});

/** Something that can't be opened here: what it is, and why. */
function Card({
  icon,
  title,
  note,
  tone = "plain",
}: {
  icon: ReactNode;
  title: string;
  note: string;
  tone?: "plain" | "warning" | "danger";
}) {
  return (
    <div className="flex w-[290px] max-w-full items-center gap-3 rounded-[18px] bg-app-panel p-3 pr-4 shadow-sm ring-1 ring-app-border/70">
      <span
        className={cn(
          "flex h-12 w-11 shrink-0 flex-col items-center justify-center rounded-[10px]",
          tone === "warning" && "bg-app-warning/10 text-app-warning",
          tone === "danger" && "bg-app-danger/10 text-app-danger",
          tone === "plain" && "bg-app-accent/10 text-app-accent",
        )}
      >
        {icon}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-base font-medium">{title}</span>
        <span className="truncate text-sm text-app-muted">{note}</span>
      </span>
    </div>
  );
}
