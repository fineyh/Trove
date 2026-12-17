import { Lock, MessagesSquare, MonitorOff, QrCode, WifiOff, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../lib/cn";
import type { Conversation } from "../types";
import * as api from "./api";
import { MiniPlayer } from "./AudioCard";
import { stopAudio, useAudioLoaded } from "./audio";
import { ConversationPage } from "./ConversationPage";
import { useWide } from "./layout";
import { ListPage } from "./ListPage";
import { Spinner } from "./parts";
import { isAnimated, open, replace, useRoute } from "./route";

/** Why there is nothing to show. */
type Closed = "offline" | "locked" | "unpaired" | "expired" | "empty";

interface Content {
  spaces: api.Space[];
  space: api.Space;
  /** null while they are on their way. */
  conversations: Conversation[] | null;
}

interface Shown {
  lib: string;
  conv: Conversation;
  grid: boolean;
  /** Slides in, or out. */
  moves: boolean;
  leaving: boolean;
}

const CLOSED: Record<Closed, { icon: LucideIcon; text: string; hint: string }> = {
  offline: { icon: WifiOff, text: "无法连接电脑", hint: "请确认 Trove 正在运行，且此设备与电脑连接同一 Wi-Fi" },
  locked: { icon: Lock, text: "电脑上的 Trove 已锁定", hint: "在电脑上解锁后重试" },
  unpaired: { icon: QrCode, text: "此设备尚未添加", hint: "在电脑上打开 设置 → 移动端访问，用相机扫描二维码" },
  expired: { icon: QrCode, text: "二维码已过期", hint: "请在电脑上重新显示二维码并扫描" },
  empty: { icon: MonitorOff, text: "没有可访问的空间", hint: "空间未开放，或已在电脑上锁定" },
};

// An iPhone keeps a home screen app's cookie apart from Safari's: scanning
// again pairs Safari, and the app gets it only when added anew.
if ((navigator as { standalone?: boolean }).standalone) {
  CLOSED.unpaired.hint = "用相机扫描电脑上的二维码，再从浏览器重新添加到主屏幕";
}

function closedBy(e: unknown): Closed {
  const status = e instanceof api.ApiError ? e.status : 0;
  if (status === 401) return "unpaired";
  if (status === 423) return "locked";
  // The space was locked between the two requests.
  if (status === 404) return "empty";
  return "offline";
}

// ─── pairing ────────────────────────────────────────────────────────────────

/** The code from the QR, taken out of the address bar at once. */
function takeCode(): string | null {
  const m = /^#p=([0-9a-f]+)$/.exec(window.location.hash);
  if (!m) return null;
  window.history.replaceState(null, "", "#/");
  return m[1];
}
// Once per page load: React's development mode runs effects twice, and a
// code works only once.
let pairing: Promise<void> | null = null;
{
  const code = takeCode();
  if (code) pairing = api.pair(code);
}

// ─── which space ────────────────────────────────────────────────────────────

const LAST_SPACE = "trove.space";

function lastSpace(): string | null {
  try {
    return window.localStorage.getItem(LAST_SPACE);
  } catch {
    return null;
  }
}

function keepSpace(id: string): void {
  try {
    window.localStorage.setItem(LAST_SPACE, id);
  } catch {
    // Private browsing: it starts at the first space next time.
  }
}

// ─── app ────────────────────────────────────────────────────────────────────

export function MobileApp() {
  const route = useRoute();
  const routed = useRef(route);
  routed.current = route;

  const [content, setContent] = useState<Content | null>(null);
  const [closed, setClosed] = useState<Closed | null>(null);
  /** Content is on screen, but the computer stopped answering. */
  const [lost, setLost] = useState(false);
  const [busy, setBusy] = useState(false);
  const playerOpen = useAudioLoaded();
  const wide = useWide();
  /** Goes up whenever the pages should look for new content. */
  const [tick, setTick] = useState(0);
  const run = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++run.current;
    const stale = () => mine !== run.current;
    setBusy(true);
    try {
      if (pairing) {
        try {
          await pairing;
        } catch (e) {
          const why = closedBy(e);
          if (!stale()) setClosed(why === "unpaired" ? "expired" : why);
          return;
        } finally {
          pairing = null;
        }
      }
      const spaces = await api.listSpaces();
      if (stale()) return;
      const wanted = [routed.current.lib, lastSpace()];
      const space = wanted.map((id) => spaces.find((s) => s.id === id)).find(Boolean) ?? spaces[0];
      if (!space) throw new api.ApiError(404);
      keepSpace(space.id);
      if (routed.current.lib !== space.id) replace({ lib: space.id, conv: null, grid: false, msg: null });
      // The name is there at once; the list follows.
      setContent((old) => ({ spaces, space, conversations: old?.space.id === space.id ? old.conversations : null }));
      const conversations = await api.listConversations(space.id);
      if (stale()) return;
      setContent({ spaces, space, conversations });
      setClosed(null);
      setLost(false);
      setTick((t) => t + 1);
    } catch (e) {
      if (stale()) return;
      const why = closedBy(e);
      if (why === "offline") {
        // What is on screen may stay; everything else has to go.
        setLost(true);
        setClosed((old) => old ?? "offline");
      } else {
        setContent(null);
        setClosed(why);
        stopAudio();
      }
    } finally {
      if (!stale()) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onShow = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    // A second scan in a tab that is already open only changes the hash.
    const onHash = () => {
      const code = takeCode();
      if (!code) return;
      pairing = api.pair(code);
      void refresh();
    };
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("hashchange", onHash);
    return () => {
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("hashchange", onHash);
    };
  }, [refresh]);

  const onError = useCallback(
    (e: unknown) => {
      if (api.isUnreachable(e)) setLost(true);
      else void refresh();
    },
    [refresh],
  );
  const onCheck = useCallback(() => void refresh(), [refresh]);

  // The browser's back button can lead into another space.
  const spaceId = content?.space.id;
  useEffect(() => {
    if (spaceId && route.lib && route.lib !== spaceId) void refresh();
  }, [route.lib, spaceId, refresh]);

  const conversations = content?.conversations;
  const inSpace = route.lib === spaceId;
  const conv = (inSpace && conversations?.find((c) => c.id === route.conv)) || null;
  useEffect(() => {
    if (inSpace && conversations && route.conv !== null && !conv) {
      replace({ lib: route.lib, conv: null, grid: false, msg: null });
    }
  }, [inSpace, conversations, route.lib, route.conv, conv]);

  // A page that is left stays until it has slid out.
  const [shown, setShown] = useState<Shown | null>(null);
  if (conv && spaceId) {
    const same = shown !== null && !shown.leaving && shown.lib === spaceId && shown.conv.id === conv.id;
    if (!same || shown.conv !== conv || shown.grid !== route.grid) {
      setShown({ lib: spaceId, conv, grid: route.grid, moves: same ? shown.moves : !wide && isAnimated(), leaving: false });
    }
  } else if (shown && !shown.leaving) {
    setShown(!wide && isAnimated() && content ? { ...shown, moves: true, leaving: true } : null);
  }

  if (!content) {
    return closed ? (
      <ClosedScreen why={closed} busy={busy} onRetry={() => void refresh()} />
    ) : (
      <Spinner size={26} className="fixed inset-0 text-app-muted" />
    );
  }
  const { spaces, space } = content;
  return (
    <div
      className="fixed inset-x-[var(--safe-x)] inset-y-0 select-none overflow-hidden bg-app text-app-fg"
      // What pages leave free at the bottom: the phone's own bar, the player.
      style={{ ["--bottom" as string]: playerOpen ? "calc(var(--safe-bottom) + 72px)" : "var(--safe-bottom)" }}
    >
      <div
        aria-hidden={conv !== null && !wide}
        className={cn(
          "absolute inset-y-0 left-0 ease-out",
          wide ? "w-[var(--list)] border-r border-app-border" : "w-full",
          !wide && shown?.moves && "transition-transform duration-[340ms]",
          !wide && conv && "-translate-x-1/4",
        )}
      >
        <ListPage
          spaces={spaces}
          space={space}
          conversations={content.conversations}
          wide={wide}
          active={conv?.id ?? null}
          onOpen={(id) => {
            const to = { lib: space.id, conv: id, grid: false, msg: null };
            // Beside each other, going through the list is one step back.
            if (wide && route.conv !== null) replace(to);
            else open(to);
          }}
          onSwitch={(id) => {
            stopAudio();
            keepSpace(id);
            replace({ lib: id, conv: null, grid: false, msg: null });
          }}
        />
      </div>
      <div className={cn("absolute inset-y-0 right-0", wide ? "left-[var(--list)]" : "pointer-events-none left-0 z-20 [&>*]:pointer-events-auto")}>
        {shown && (
          <div
            key={`${space.id}/${shown.conv.id}`}
            className={cn(
              "absolute inset-0",
              !wide && "shadow-2xl",
              !wide && shown.moves && (shown.leaving ? "page-out" : "page-in"),
            )}
            onAnimationEnd={(e) => {
              if (e.target === e.currentTarget && shown.leaving) setShown(null);
            }}
          >
            <ConversationPage
              space={space}
              conv={shown.conv}
              grid={shown.grid}
              wide={wide}
              msg={shown.leaving ? null : route.msg}
              tick={tick}
              onError={onError}
              onCheck={onCheck}
            />
          </div>
        )}
        {wide && !shown && content.conversations !== null && (
          <div className="flex h-full flex-col items-center justify-center gap-4 pb-[6vh] text-app-muted">
            <MessagesSquare size={44} strokeWidth={1.4} />
            选择一个会话
          </div>
        )}
        <MiniPlayer />
      </div>
      {lost && (
        <button
          type="button"
          onClick={() => void refresh()}
          className="rise fixed left-1/2 top-[calc(var(--header)+8px)] z-30 flex h-10 -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full bg-app-fg pl-4 pr-5 text-sm font-medium text-app shadow-lg active:opacity-80"
        >
          <WifiOff size={16} />
          无法连接电脑
          <span className="pl-1 opacity-70">{busy ? "连接中…" : "重试"}</span>
        </button>
      )}
    </div>
  );
}

function ClosedScreen({ why, busy, onRetry }: { why: Closed; busy: boolean; onRetry: () => void }) {
  const { icon: Icon, text, hint } = CLOSED[why];
  return (
    <div className="fixed inset-0 flex flex-col items-center justify-center bg-app px-10 pb-[12vh] text-center text-app-fg">
      <Icon size={44} strokeWidth={1.5} className="text-app-muted" />
      <h1 className="pt-5 text-xl font-semibold">{text}</h1>
      <p className="max-w-[280px] pt-2 text-base text-app-secondary">{hint}</p>
      <button
        type="button"
        disabled={busy}
        onClick={onRetry}
        className="mt-7 flex h-12 min-w-[132px] items-center justify-center rounded-full bg-app-accent px-8 text-[16px] font-medium text-app-on-accent transition-opacity active:opacity-80 disabled:opacity-60"
      >
        {busy ? "连接中…" : "重试"}
      </button>
    </div>
  );
}
