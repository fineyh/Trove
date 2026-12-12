import * as ipc from "../ipc/client";
import type { Message } from "../types";
import { useConvMediaStore } from "./convMedia";
import { useMessagesStore } from "./messages";

/**
 * Give a file a time of the user's own, or (`null`) go back to the file's
 * (ADR-065). Copies on screen change at once; where it sits in the lists
 * follows with the backend's `conv:changed`. Returns the message as it is now.
 */
export async function saveMediaTime(
  lib: string,
  message: Message,
  time: { at: number; offset: number } | null,
): Promise<Message> {
  const media = message.media!;
  await ipc.setMediaTime(lib, media.id, time);
  const fresh = (await ipc.getMessages(lib, [message.id]))[0] ?? message;
  const patch = { takenAt: fresh.media?.takenAt ?? null, takenOffset: fresh.media?.takenOffset ?? null };
  useMessagesStore.getState().patchMedia(media.id, patch);
  useConvMediaStore.getState().patchMedia(media.id, patch);
  return fresh;
}
