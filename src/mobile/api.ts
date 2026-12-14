// The phone's read-only API (src-tauri/src/services/remote/routes.rs).
import type { Conversation, Message } from "../types";

export interface Space {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
}

export interface MessagePage {
  /** Oldest → newest; the first page is the newest one. */
  items: Message[];
  more: boolean;
}

/** `status` 0 = the computer can't be reached. */
export class ApiError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

export const isUnreachable = (e: unknown) => !(e instanceof ApiError) || e.status === 0;

const TIMEOUT_MS = 8000;

async function request(path: string, init?: RequestInit): Promise<Response> {
  // A sleeping computer doesn't refuse, it just never answers.
  const abort = new AbortController();
  const timer = window.setTimeout(() => abort.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(path, { ...init, signal: abort.signal });
  } catch {
    throw new ApiError(0);
  } finally {
    window.clearTimeout(timer);
  }
  if (!res.ok) throw new ApiError(res.status);
  return res;
}

async function getJson<T>(path: string): Promise<T> {
  return (await request(path)).json() as Promise<T>;
}

export async function pair(code: string): Promise<void> {
  // An iPad calls itself a Mac; only the screen tells them apart.
  const touch = navigator.maxTouchPoints > 1;
  await request("/api/pair", { method: "POST", body: JSON.stringify({ code, touch }) });
}

export const listSpaces = () => getJson<Space[]>("/api/spaces");

export const listConversations = (lib: string) => getJson<Conversation[]>(`/api/${lib}/conversations`);

/** Everything in a conversation, or only its files. */
export type FeedKind = "messages" | "media";

export function listPage(lib: string, conv: number, kind: FeedKind, before?: Message): Promise<MessagePage> {
  const q = before ? `?beforeAt=${before.createdAt}&beforeId=${before.id}` : "";
  return getJson<MessagePage>(`/api/${lib}/conversations/${conv}/${kind}${q}`);
}

export const thumbSrc = (lib: string, id: number) => `/m/${lib}/thumb/${id}`;
/** `inline`: big enough inside a conversation; else for the whole screen. */
export const previewSrc = (lib: string, id: number, inline = false) =>
  `/m/${lib}/preview/${id}${inline ? "?inline" : ""}`;
export const mediaSrc = (lib: string, id: number) => `/m/${lib}/media/${id}`;
/** `version` only keeps an old picture from being shown after a change. */
export const avatarSrc = (lib: string, id: number, version: number) => `/m/${lib}/avatar/${id}?v=${version}`;
