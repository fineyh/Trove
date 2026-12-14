// A conversation's messages (or files), paged from the newest end.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Message } from "../types";
import * as api from "./api";

export interface Feed {
  /** Oldest → newest; null until the first page is here. */
  items: readonly Message[] | null;
  more: boolean;
  /** The last page didn't come: the computer is out of reach. */
  failed: boolean;
  loadOlder: () => void;
}

const isOlder = (a: Message, b: Message) => a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id);

/** A newer look at the newest page, joined to the older ones already here. */
function joinNewest(old: readonly Message[] | null, page: api.MessagePage): { items: readonly Message[]; more?: boolean } {
  if (!old || old.length === 0 || !page.more) return page;
  const first = page.items[0];
  const before = old.filter((m) => isOlder(m, first));
  // More came in than one page holds: what lies between isn't known.
  if (before.length === old.length) return page;
  const tail = old.slice(before.length);
  if (JSON.stringify(tail) === JSON.stringify(page.items)) return { items: old };
  return { items: [...before, ...page.items] };
}

/**
 * `active` false: don't load yet. `tick` changes when the page is looked at
 * again, and the newest page is fetched anew.
 */
export function useFeed(
  lib: string,
  conv: number,
  kind: api.FeedKind,
  active: boolean,
  tick: number,
  onError: (e: unknown) => void,
): Feed {
  const [items, setItems] = useState<readonly Message[] | null>(null);
  const [more, setMore] = useState(true);
  const [failed, setFailed] = useState(false);
  const held = useRef(items);
  held.current = items;
  const busy = useRef(false);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => void (gone.current = true);
  }, []);

  const load = useCallback(
    async (older: boolean) => {
      if (busy.current) return;
      busy.current = true;
      setFailed(false);
      try {
        const page = await api.listPage(lib, conv, kind, older ? held.current?.[0] : undefined);
        if (gone.current) return;
        if (older) {
          setItems((old) => [...page.items, ...(old ?? [])]);
          setMore(page.more);
        } else {
          const next = joinNewest(held.current, page);
          setItems(next.items);
          if (next.more !== undefined) setMore(next.more);
        }
      } catch (e) {
        if (gone.current) return;
        setFailed(true);
        onError(e);
      } finally {
        busy.current = false;
      }
    },
    [lib, conv, kind, onError],
  );

  useEffect(() => {
    if (active) void load(false);
  }, [active, tick, load]);

  const loadOlder = useCallback(() => {
    if (held.current !== null) void load(true);
  }, [load]);

  return { items, more, failed, loadOlder };
}
