import { CloudOff } from "lucide-react";
import { memo, useMemo } from "react";
import { messageTitle } from "../lib/media";
import type { Message } from "../types";
import { Older } from "./MessageFeed";
import { Duration, Spinner, Tile } from "./parts";
import type { Feed } from "./useFeed";

interface Props {
  lib: string;
  feed: Feed;
  /** Pictures and videos of the feed, newest first. */
  items: readonly Message[];
  onOpen: (id: number) => void;
}

/** A conversation's pictures and videos by month, newest first. */
export function MediaGrid({ lib, feed, items, onOpen }: Props) {
  const months = useMemo(() => byMonth(items), [items]);
  return (
    // The space for the header is inside, not padding of the scroller: what
    // sticks would count that twice and hang in the middle of the pictures.
    <div className="scroller h-full">
      <div className="pb-[var(--bottom)] pt-[var(--header)]">
        {months.map((m) => (
          <section key={m.key}>
            <h2 className="sticky top-[var(--header)] z-10 bg-app/80 px-4 pb-2 pt-2.5 text-[16px] font-semibold backdrop-blur-xl">
              {m.label}
            </h2>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min((100%-4px)/3,150px),1fr))] gap-[2px]">
              {m.items.map((x) => (
                <Cell key={x.id} lib={lib} message={x} onOpen={onOpen} />
              ))}
            </div>
          </section>
        ))}
        {feed.items === null && !feed.failed && <Spinner className="absolute inset-0 text-app-muted" />}
        {feed.items !== null && feed.more && <Older failed={feed.failed} onSeen={feed.loadOlder} tick={feed.items} />}
        {feed.items !== null && !feed.more && items.length === 0 && (
          <p className="pt-[30vh] text-center text-app-muted">没有图片或视频</p>
        )}
      </div>
    </div>
  );
}

const Cell = memo(function Cell({ lib, message, onOpen }: { lib: string; message: Message; onOpen: (id: number) => void }) {
  const media = message.media!;
  return (
    <button
      type="button"
      data-msg={message.id}
      aria-label={messageTitle(message)}
      onClick={() => onOpen(message.id)}
      className="relative aspect-square overflow-hidden bg-app-subtle transition-opacity duration-fast active:opacity-80"
    >
      <Tile lib={lib} media={media} />
      {media.status === "offline" && (
        <span className="absolute left-1.5 top-1.5 text-white drop-shadow">
          <CloudOff size={14} />
        </span>
      )}
      {media.kind === "video" && <Duration media={media} />}
    </button>
  );
});

function byMonth(items: readonly Message[]): { key: string; label: string; items: Message[] }[] {
  const thisYear = new Date().getFullYear();
  const out: { key: string; label: string; items: Message[] }[] = [];
  for (const m of items) {
    const d = new Date(m.createdAt);
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    if (out[out.length - 1]?.key !== key) {
      const year = d.getFullYear() === thisYear ? "" : `${d.getFullYear()}年`;
      out.push({ key, label: `${year}${d.getMonth() + 1}月`, items: [] });
    }
    out[out.length - 1].items.push(m);
  }
  return out;
}
