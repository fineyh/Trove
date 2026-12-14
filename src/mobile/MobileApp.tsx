import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { Conversation } from "../types";
import * as api from "./api";
import { MediaPage } from "./MediaPage";
import { open, replace, useRoute } from "./route";

type State =
  | { at: "connecting" | "offline" | "locked" | "unpaired" | "expired" | "empty" }
  | { at: "ready"; space: api.Space; conversations: Conversation[] };

const TEXT: Record<Exclude<State["at"], "ready">, string> = {
  connecting: "正在连接…",
  offline: "无法连接电脑",
  locked: "电脑上的 Trove 已锁定",
  unpaired: "请用相机扫描电脑上的二维码",
  expired: "二维码已过期，请扫描新的",
  empty: "电脑上没有开放的空间，或空间已锁定",
};

function stateFor(e: unknown): State {
  const status = e instanceof api.ApiError ? e.status : -1;
  if (status === 401) return { at: "unpaired" };
  if (status === 423) return { at: "locked" };
  // 404 here means the space was locked between the two requests.
  if (status === 404) return { at: "empty" };
  return { at: "offline" };
}

/** The pairing code from the QR, taken out of the address bar at once. */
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

async function load(): Promise<State> {
  if (pairing) {
    try {
      await pairing;
    } catch (e) {
      const s = stateFor(e);
      return s.at === "unpaired" ? { at: "expired" } : s;
    }
    pairing = null;
  }
  try {
    const [space] = await api.listSpaces();
    if (!space) return { at: "empty" };
    return { at: "ready", space, conversations: await api.listConversations(space.id) };
  } catch (e) {
    return stateFor(e);
  }
}

export function MobileApp() {
  const [state, setState] = useState<State>({ at: "connecting" });
  const route = useRoute();

  const refresh = useCallback(() => {
    void load().then(setState);
  }, []);

  useEffect(() => {
    refresh();
    const onShow = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
  }, [refresh]);

  // A second scan in a tab that is already open only changes the hash.
  useEffect(() => {
    const onHash = () => {
      const code = takeCode();
      if (!code) return;
      pairing = api.pair(code);
      refresh();
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [refresh]);

  const conv = state.at === "ready" ? state.conversations.find((c) => c.id === route.conv) : undefined;
  useEffect(() => {
    if (state.at === "ready" && route.conv !== null && !conv) replace({ conv: null, msg: null });
  }, [state, route.conv, conv]);

  if (state.at !== "ready") {
    return (
      <Screen>
        <div className="flex h-full flex-col items-center justify-center gap-5 px-8 text-center text-base text-app-secondary">
          {TEXT[state.at]}
          {state.at !== "connecting" && (
            <button
              type="button"
              className="h-10 rounded-lg bg-app-hover/[0.07] px-5 text-base text-app-fg active:bg-app-hover/[0.12]"
              onClick={() => {
                setState({ at: "connecting" });
                refresh();
              }}
            >
              重试
            </button>
          )}
        </div>
      </Screen>
    );
  }

  if (conv) {
    return (
      <Screen>
        <MediaPage key={`${state.space.id}/${conv.id}`} lib={state.space.id} conv={conv} msg={route.msg} onDenied={refresh} />
      </Screen>
    );
  }

  return (
    <Screen>
      <header className="flex h-12 shrink-0 items-center px-4 text-lg font-semibold">{state.space.name}</header>
      <div className="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
        {state.conversations.map((c) => (
          <button
            key={c.id}
            type="button"
            onClick={() => open({ conv: c.id, msg: null })}
            className="flex h-16 w-full items-center gap-3 px-4 text-left active:bg-app-hover/[0.07]"
          >
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-app-accent/10 text-lg font-medium text-app-accent">
              {[...c.name.trim()][0] ?? "?"}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-base font-medium">{c.name}</span>
              <span className="block truncate text-sm text-app-muted">{c.messageCount} 条</span>
            </span>
          </button>
        ))}
        {state.conversations.length === 0 && <p className="p-8 text-center text-base text-app-muted">没有会话</p>}
      </div>
    </Screen>
  );
}

function Screen({ children }: { children: ReactNode }) {
  return <div className="flex h-dvh flex-col bg-app pt-[env(safe-area-inset-top)] text-app-fg">{children}</div>;
}
