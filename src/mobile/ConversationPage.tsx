import { ChevronLeft, LayoutGrid, MessageCircle } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { cn } from "../lib/cn";
import { isImageMedia } from "../lib/media";
import type { Conversation, Message } from "../types";
import type { Space } from "./api";
import { MediaGrid } from "./MediaGrid";
import { MessageFeed } from "./MessageFeed";
import { Header, IconBtn, Quiet } from "./parts";
import { back, open, replace } from "./route";
import { useFeed, type Feed } from "./useFeed";
import { Viewer } from "./Viewer";

interface Props {
  space: Space;
  conv: Conversation;
  grid: boolean;
  /** The list is beside it: nothing to go back to. */
  wide: boolean;
  /** Message open in the viewer. */
  msg: number | null;
  /** Changes when the page is looked at again. */
  tick: number;
  onError: (e: unknown) => void;
  /** A picture or video didn't load; browsers don't say why. */
  onCheck: () => void;
}

const isViewable = (m: Message) => m.media !== null && (isImageMedia(m.media) || m.media.kind === "video");
const NONE: readonly Message[] = Object.freeze([]);

export function ConversationPage({ space, conv, grid, wide, msg, tick, onError, onCheck }: Props) {
  // Each is loaded when first looked at, then kept with its place.
  const gridSeen = useRef(grid);
  const chatSeen = useRef(!grid);
  if (grid) gridSeen.current = true;
  else chatSeen.current = true;
  const messages = useFeed(space.id, conv.id, "messages", chatSeen.current, tick, onError);
  const media = useFeed(space.id, conv.id, "media", gridSeen.current, tick, onError);

  // The viewer goes the way the page it was opened from does: time runs to
  // the right from a conversation, and reading order from the grid.
  const inChat = useMemo(() => messages.items?.filter(isViewable) ?? NONE, [messages.items]);
  const inGrid = useMemo(() => media.items?.filter(isViewable).reverse() ?? NONE, [media.items]);
  const feed: Feed = grid ? media : messages;
  const list: readonly Message[] = grid ? inGrid : inChat;
  const index = msg === null ? -1 : list.findIndex((m) => m.id === msg);

  const here = useMemo(() => ({ lib: space.id, conv: conv.id, grid, msg: null }), [space.id, conv.id, grid]);
  const openMsg = useCallback((id: number) => open({ ...here, msg: id }), [here]);

  // A reload with the viewer open, and the message isn't on the first page.
  useEffect(() => {
    if (msg !== null && index < 0 && feed.items !== null) replace(here);
  }, [msg, index, feed.items, here]);

  // The older end of the list is near: have the next page ready.
  const left = grid ? list.length - 1 - index : index;
  const { more, failed, loadOlder } = feed;
  useEffect(() => {
    if (index >= 0 && left < 4 && more && !failed) loadOlder();
  }, [index, left, more, failed, loadOlder, feed.items]);

  const layers = useRef<HTMLDivElement>(null);
  /** The picture on the page underneath, brought into view. */
  const originOf = useCallback(
    (id: number): HTMLElement | null => {
      const el = layers.current?.querySelector<HTMLElement>(`[data-layer="${grid ? "grid" : "chat"}"] [data-msg="${id}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.bottom < 80 || r.top > window.innerHeight - 40) el.scrollIntoView({ block: "center" });
      return el;
    },
    [grid],
  );

  const layer = (on: boolean) =>
    cn("absolute inset-0 transition-opacity duration-slow", on ? "opacity-100" : "pointer-events-none invisible opacity-0");

  return (
    <div className="absolute inset-0 bg-app">
      <Header>
        {!wide && (
          <IconBtn label="返回" onClick={() => back({ lib: space.id, conv: null, grid: false, msg: null })} className="ml-0.5">
            <ChevronLeft size={26} />
          </IconBtn>
        )}
        <h1 className={cn("min-w-0 flex-1 truncate text-[17px] font-semibold", wide && "pl-5")}>{conv.name}</h1>
        <IconBtn label={grid ? "消息" : "图片和视频"} onClick={() => replace({ ...here, grid: !grid })} className="mr-1 text-app-accent">
          {grid ? <MessageCircle size={22} /> : <LayoutGrid size={22} />}
        </IconBtn>
      </Header>
      <div ref={layers} className="absolute inset-0">
        <div data-layer="chat" className={layer(!grid)}>
          <Quiet.Provider value={index >= 0}>
            {chatSeen.current && <MessageFeed lib={space.id} feed={messages} onOpen={openMsg} />}
          </Quiet.Provider>
        </div>
        <div data-layer="grid" className={layer(grid)}>
          {gridSeen.current && <MediaGrid lib={space.id} feed={media} items={inGrid} onOpen={openMsg} />}
        </div>
      </div>
      {index >= 0 && (
        <Viewer
          lib={space.id}
          items={list}
          index={index}
          originOf={originOf}
          onMove={(i) => replace({ ...here, msg: list[i].id })}
          onClose={() => back(here)}
          onFailed={onCheck}
        />
      )}
    </div>
  );
}
