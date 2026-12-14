import { AudioLines, Check, ChevronDown, CloudOff, FileText, Image, Pin, Video } from "lucide-react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { LibraryAvatar } from "../components/library/LibraryAvatar";
import { cn } from "../lib/cn";
import { formatListTime } from "../lib/datetime";
import type { Conversation } from "../types";
import type { Space } from "./api";
import { Avatar, Header, Spinner } from "./parts";
import { back, openSheet, useSheetOpen } from "./route";

interface Props {
  spaces: Space[];
  space: Space;
  /** null while another space's list is on its way. */
  conversations: Conversation[] | null;
  /** Beside the conversation, not under it. */
  wide: boolean;
  /** Shown beside the list. */
  active: number | null;
  onOpen: (id: number) => void;
  onSwitch: (lib: string) => void;
}

export function ListPage({ spaces, space, conversations, wide, active, onOpen, onSwitch }: Props) {
  const several = spaces.length > 1;
  const sheet = useSheetOpen();
  const title = (
    <>
      <LibraryAvatar name={space.name} icon={space.icon} color={space.color} size={30} />
      <span className="truncate text-xl font-semibold">{space.name}</span>
      {several && <ChevronDown size={20} className="shrink-0 text-app-muted" />}
    </>
  );
  return (
    <div className="absolute inset-0">
      <Header>
        {several ? (
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={openSheet}
            className="flex h-full min-w-0 items-center gap-2.5 px-4 transition-opacity active:opacity-60"
          >
            {title}
          </button>
        ) : (
          <div className="flex min-w-0 items-center gap-2.5 px-4">{title}</div>
        )}
      </Header>

      <div className="scroller h-full pb-[calc(var(--bottom)+8px)] pt-[calc(var(--header)+4px)]">
        {conversations === null ? (
          <Spinner className="h-40 text-app-muted" />
        ) : conversations.length === 0 ? (
          <p className="pt-[30vh] text-center text-app-muted">没有会话</p>
        ) : (
          conversations.map((c) => (
            <Row key={c.id} space={space} conv={c} wide={wide} active={wide && c.id === active} onOpen={() => onOpen(c.id)} />
          ))
        )}
      </div>

      {sheet && several && (
        <SpaceSheet
          spaces={spaces}
          current={space.id}
          wide={wide}
          onClose={() => back({ lib: space.id, conv: null, grid: false, msg: null })}
          onPick={(id) =>
            back({ lib: space.id, conv: null, grid: false, msg: null }, () => {
              if (id !== space.id) onSwitch(id);
            })
          }
        />
      )}
    </div>
  );
}

const PREVIEW_ICONS: Partial<Record<NonNullable<Conversation["previewKind"]>, ReactNode>> = {
  image: <Image size={15} className="shrink-0" />,
  video: <Video size={15} className="shrink-0" />,
  audio: <AudioLines size={15} className="shrink-0" />,
  other: <FileText size={15} className="shrink-0" />,
};

function Row({
  space,
  conv,
  wide,
  active,
  onOpen,
}: {
  space: Space;
  conv: Conversation;
  wide: boolean;
  active: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-current={active || undefined}
      className={cn(
        "flex h-[74px] items-center gap-3 text-left transition-colors duration-fast active:bg-app-hover/[0.06]",
        wide ? "mx-2 w-[calc(100%-16px)] rounded-[16px] px-2.5" : "w-full px-4",
        active && "bg-app-accent/[0.11] dark:bg-app-accent/[0.2]",
      )}
    >
      <Avatar space={space} conv={conv} size={50} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline gap-3">
          <span className="min-w-0 flex-1 truncate text-[16px] font-medium">{conv.name}</span>
          <span className="shrink-0 text-xs text-app-muted">{formatListTime(conv.updatedAt)}</span>
        </span>
        <span className="flex items-center gap-1.5 text-sm text-app-muted">
          {conv.sourceOffline ? (
            <span className="flex flex-1 items-center gap-1.5 text-app-warning">
              <CloudOff size={15} className="shrink-0" />
              离线
            </span>
          ) : (
            <>
              {conv.previewKind && PREVIEW_ICONS[conv.previewKind]}
              <span className="min-w-0 flex-1 truncate">{conv.preview ?? "没有内容"}</span>
            </>
          )}
          {conv.pinned && <Pin size={13} className="shrink-0 -rotate-45" />}
        </span>
      </span>
    </button>
  );
}

function SpaceSheet({
  spaces,
  current,
  wide,
  onPick,
  onClose,
}: {
  spaces: Space[];
  current: string;
  /** Drops down from the name; a sheet across a tablet is far from the hand. */
  wide: boolean;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  return createPortal(
    <div className={cn("fixed inset-0 z-40 flex flex-col text-app-fg", wide ? "items-start" : "justify-end")}>
      <div className={cn("absolute inset-0 animate-fade-in", wide ? "bg-black/10" : "bg-black/40")} onClick={onClose} />
      <div
        role="dialog"
        aria-label="切换空间"
        className={cn(
          "scroller relative max-h-[70dvh] rounded-[22px] bg-app-panel p-2 shadow-xl",
          wide
            ? "ml-[calc(var(--safe-x)+12px)] mt-[calc(var(--header)+2px)] w-[280px] animate-pop-in ring-1 ring-app-border/70"
            : "sheet-in mx-2 mb-[calc(var(--safe-bottom)+8px)]",
        )}
      >
        {spaces.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-current={s.id === current}
            onClick={() => onPick(s.id)}
            className="flex h-[60px] w-full items-center gap-3 rounded-[14px] px-3 text-left transition-colors duration-fast active:bg-app-hover/[0.06]"
          >
            <LibraryAvatar name={s.name} icon={s.icon} color={s.color} size={38} />
            <span className="min-w-0 flex-1 truncate text-[16px] font-medium">{s.name}</span>
            {s.id === current && <Check size={20} className="shrink-0 text-app-accent" />}
          </button>
        ))}
      </div>
    </div>,
    document.body,
  );
}
