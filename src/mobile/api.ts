// The phone's read-only API (src-tauri/src/services/remote/routes.rs).
import type { Conversation, Message } from "../types";

export interface Space {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
}

export interface MediaPage {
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
  await request("/api/pair", { method: "POST", body: JSON.stringify({ code }) });
}

export const listSpaces = () => getJson<Space[]>("/api/spaces");

export const listConversations = (lib: string) => getJson<Conversation[]>(`/api/${lib}/conversations`);

export function listMedia(lib: string, conv: number, before?: Message): Promise<MediaPage> {
  const q = before ? `?beforeAt=${before.createdAt}&beforeId=${before.id}` : "";
  return getJson<MediaPage>(`/api/${lib}/conversations/${conv}/media${q}`);
}

export const thumbSrc = (lib: string, id: number) => `/m/${lib}/thumb/${id}`;
export const previewSrc = (lib: string, id: number) => `/m/${lib}/preview/${id}`;
export const mediaSrc = (lib: string, id: number) => `/m/${lib}/media/${id}`;
