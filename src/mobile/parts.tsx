// Pieces shared by the phone's pages.
import { Folder, ImageIcon, ImageOff, Play, VideoIcon } from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";
import { cn } from "../lib/cn";
import { libraryColor } from "../lib/libraryColors";
import { formatDuration, isImageMedia } from "../lib/media";
import type { Conversation, MediaPayload } from "../types";
import * as api from "./api";

/** Over the top of a page; what scrolls shows through. */
export function Header({ children }: { children: ReactNode }) {
  return (
    <header className="absolute inset-x-0 top-0 z-20 bg-app/80 pt-[var(--safe-top)] backdrop-blur-xl">
      <div className="flex h-[52px] items-center">{children}</div>
    </header>
  );
}

/** 44px, the least a finger hits reliably. */
export function IconBtn({
  label,
  onClick,
  children,
  className,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className={cn("flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-opacity active:opacity-50", className)}
    >
      {children}
    </button>
  );
}

/** As on the desktop: the picture the user chose, else the first letter (a
 *  folder for a synced one) in the space's colour (ADR-050). */
export function Avatar({ space, conv, size }: { space: api.Space; conv: Conversation; size: number }) {
  const [failed, setFailed] = useState<string | null>(null);
  const src = conv.hasAvatar ? api.avatarSrc(space.id, conv.id, conv.updatedAt) : null;
  const shown = src !== null && failed !== src;
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden font-semibold",
        shown
          ? "bg-app-subtle"
          : "bg-[color:color-mix(in_srgb,var(--tint)_14%,transparent)] text-[color:color-mix(in_srgb,var(--tint)_75%,black)] dark:bg-[color:color-mix(in_srgb,var(--tint)_26%,transparent)] dark:text-[color:color-mix(in_srgb,var(--tint)_50%,white)]",
      )}
      style={{
        width: size,
        height: size,
        fontSize: size * 0.4,
        borderRadius: Math.round(size * 0.26),
        ["--tint" as string]: libraryColor(space.color).bg,
      }}
    >
      {shown ? (
        <img src={src} alt="" draggable={false} className="h-full w-full object-cover" onError={() => setFailed(src)} />
      ) : conv.kind === "folder_watch" ? (
        <Folder size={Math.round(size * 0.45)} />
      ) : (
        Array.from(conv.name.trim())[0]
      )}
    </span>
  );
}

/** Something on top needs the connection: a phone's browser opens six at a
 *  time, and a slow network is shared by all of them. */
export const Quiet = createContext(false);

/** A picture or video as a tile filling its box. `sharp`: shown large, so a
 *  thumbnail alone would look soft. */
export function Tile({ lib, media, sharp }: { lib: string; media: MediaPayload; sharp?: boolean }) {
  const [ready, setReady] = useState(false);
  const [sharpReady, setSharpReady] = useState(false);
  const quiet = useContext(Quiet);
  const isImage = isImageMedia(media);
  const ok = media.status === "ok";
  const fill = "absolute inset-0 h-full w-full object-cover transition-opacity duration-slow";
  return (
    <>
      {media.hasThumb ? (
        <img
          src={api.thumbSrc(lib, media.id)}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setReady(true)}
          className={cn(fill, !ready && "opacity-0", !ok && "opacity-50 grayscale")}
        />
      ) : (
        !sharp && (
          <span className="absolute inset-0 flex items-center justify-center text-app-muted">
            {media.status === "missing" ? <ImageOff size={22} /> : isImage ? <ImageIcon size={22} /> : <VideoIcon size={22} />}
          </span>
        )
      )}
      {sharp && ok && isImage && (
        <img
          // Without an address the browser drops what it was fetching.
          src={quiet && !sharpReady ? undefined : api.previewSrc(lib, media.id, true)}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setSharpReady(true)}
          className={cn(fill, !sharpReady && "opacity-0")}
        />
      )}
    </>
  );
}

export function Duration({ media }: { media: MediaPayload }) {
  return (
    <span className="absolute bottom-1.5 right-1.5 flex h-5 items-center gap-1 rounded-full bg-black/50 px-1.5 text-2xs font-medium text-white">
      <Play size={8} fill="currentColor" />
      {media.durationMs ? formatDuration(media.durationMs) : "视频"}
    </span>
  );
}

/** Turning while something is on its way; not shown for quick things. */
export function Spinner({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <span className={cn("late flex items-center justify-center", className)}>
      <span
        className="animate-spin rounded-full border-2 border-current border-r-transparent opacity-60"
        style={{ width: size, height: size }}
      />
    </span>
  );
}

export const FAR_PX = "900px";
