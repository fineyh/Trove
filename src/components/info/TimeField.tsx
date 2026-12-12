import { Calendar, Check, ChevronLeft, ChevronRight, Pencil } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { formatTakenTime, formatUtcOffset, fromWall, localOffset, toWall, type Wall } from "../../lib/datetime";
import { useConversationsStore } from "../../stores/conversations";
import { saveMediaTime } from "../../stores/mediaTime";
import { toast } from "../../stores/toast";
import type { MediaDetails, Message } from "../../types";
import { IconButton } from "../ui/Button";
import { useEscapeLayer } from "../ui/Modal";
import { Facts, Row } from "./Row";

interface TimeFieldProps {
  lib: string;
  message: Message;
  /** Null until read; the file's own times come from here. */
  details: MediaDetails | null;
  onSaved: (message: Message) => void;
}

/** A time the file or the import offers. `natural`: what shows when the user
 *  hasn't set one, so picking it takes theirs away. */
interface Choice {
  label: string;
  at: number;
  offset: number;
  natural: boolean;
}

/**
 * When the item is from (ADR-065). Says which time it is, and opens in place
 * to change it: type, pick a day, or take one of the file's own times. Like
 * the caption, leaving it saves and Esc puts it back.
 */
export function TimeField({ lib, message, details, onSaved }: TimeFieldProps) {
  const media = message.media!;
  const [open, setOpen] = useState(false);
  const synced = useConversationsStore((s) => s.list.find((c) => c.id === message.convId)?.kind === "folder_watch");

  const taken = media.takenAt != null;
  const at = media.takenAt ?? message.createdAt;
  const offset = taken ? (media.takenOffset ?? 0) : localOffset(at);
  // The message's date came from the file, so it says nothing about the import.
  const fileDated = synced || message.createdAt === media.takenAt || message.createdAt === details?.fileModifiedAt;

  const choices = useMemo(() => {
    if (!details) return [];
    const modified = details.fileModifiedAt;
    const all: Choice[] = [];
    if (details.fileTakenAt != null) {
      all.push({ label: "拍摄时间", at: details.fileTakenAt, offset: details.fileTakenOffset ?? 0, natural: true });
    } else if (!fileDated) {
      all.push({ label: "导入时间", at: message.createdAt, offset: localOffset(message.createdAt), natural: true });
    }
    all.push({ label: "修改时间", at: modified, offset: localOffset(modified), natural: all.length === 0 });
    if (details.fileCreatedAt != null) {
      all.push({ label: "创建时间", at: details.fileCreatedAt, offset: localOffset(details.fileCreatedAt), natural: false });
    }
    // Two that read the same are one.
    const seen = new Set<string>();
    return all.filter((c) => {
      const k = wallKey(toWall(c.at, c.offset));
      return !seen.has(k) && seen.add(k);
    });
  }, [details, fileDated, message.createdAt]);

  const save = (next: { at: number; offset: number } | null) => {
    setOpen(false);
    saveMediaTime(lib, message, next)
      .then(onSaved)
      .catch((e) => toast.error("无法调整时间", e));
  };

  if (open) {
    return <TimeEditor at={at} offset={offset} keepOffset={taken} choices={choices} onSave={save} onCancel={() => setOpen(false)} />;
  }

  const label = details?.timeSet ? "已调整" : taken ? "拍摄时间" : fileDated ? "修改时间" : "导入时间";
  return (
    <Row
      icon={<Calendar size={16} />}
      title={formatTakenTime(at, offset)}
      sub={
        <Facts
          items={[
            label,
            offset !== localOffset(at) ? formatUtcOffset(offset) : null,
            taken && !fileDated ? `导入于 ${dateText(toWall(message.createdAt, localOffset(message.createdAt)))}` : null,
          ]}
        />
      }
      tip="调整时间"
      trailing={<Pencil size={14} />}
      onClick={() => setOpen(true)}
    />
  );
}

const WEEK_HEAD = ["一", "二", "三", "四", "五", "六", "日"];
const EARLIEST_YEAR = 1900;

function TimeEditor({
  at,
  offset,
  keepOffset,
  choices,
  onSave,
  onCancel,
}: {
  at: number;
  offset: number;
  /** The time states its zone: an edited one stays in it. */
  keepOffset: boolean;
  choices: Choice[];
  onSave: (next: { at: number; offset: number } | null) => void;
  onCancel: () => void;
}) {
  const [initial] = useState(() => toWall(at, offset));
  const [draft, setDraft] = useState<Wall>(initial);
  const rootRef = useRef<HTMLDivElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);

  const next = parse(draft, keepOffset ? offset : null);
  const today = toWall(Date.now(), offset).date;

  const commit = () => {
    if (!next || wallKey(draft) === wallKey(initial)) onCancel();
    else onSave(next);
  };

  useEscapeLayer(true, onCancel);

  useEffect(() => {
    rootRef.current?.scrollIntoView({ block: "nearest" });
    dateRef.current?.focus({ preventScroll: true });
  }, []);

  // Pressing anywhere else is done with it.
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) commitRef.current();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, []);

  const pick = (c: Choice) => onSave(c.natural ? null : { at: c.at, offset: c.offset });
  const current = choices.find((c) => wallKey(toWall(c.at, c.offset)) === wallKey(draft));

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label="调整时间"
      className="animate-fade-in rounded-lg bg-app-subtle p-2"
      onKeyDown={(e) => {
        // The viewer's arrows and letters are not for here.
        if (e.key !== "Escape") e.stopPropagation();
        if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
          e.preventDefault();
          commit();
        }
      }}
    >
      <div className="flex gap-1.5">
        <input
          ref={dateRef}
          type="date"
          aria-label="日期"
          value={draft.date}
          max={today}
          onChange={(e) => setDraft((d) => ({ ...d, date: e.target.value }))}
          className={cn(fieldClass, "min-w-0 flex-1", !next && "!border-app-danger")}
        />
        <input
          type="time"
          aria-label="时间"
          value={draft.time}
          onChange={(e) => setDraft((d) => ({ ...d, time: e.target.value }))}
          className={cn(fieldClass, "w-[92px]", !next && "!border-app-danger")}
        />
      </div>

      <MonthGrid date={draft.date} max={today} onPick={(date) => setDraft((d) => ({ ...d, date }))} />

      {choices.length > 0 && (
        <div className="mt-1.5 border-t border-app-border pt-1.5">
          {choices.map((c) => (
            <button
              key={c.label}
              type="button"
              onClick={() => pick(c)}
              className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs transition-colors duration-fast hover:bg-app-hover/5 active:bg-app-hover/10"
            >
              <span className="text-app-secondary">{c.label}</span>
              <span className="flex-1 text-right tabular-nums">{shortText(toWall(c.at, c.offset))}</span>
              <Check size={14} className={cn("shrink-0 text-app-accent", c !== current && "invisible")} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const fieldClass =
  "time-input h-8 rounded-lg border border-transparent bg-app-panel px-2.5 text-sm text-app-fg outline-none transition-colors duration-fast focus:border-app-accent";

/** A month of days, Monday first, always six rows so paging doesn't jump. */
function MonthGrid({ date, max, onPick }: { date: string; max: string; onPick: (date: string) => void }) {
  const [view, setView] = useState(() => monthOf(date) ?? monthOf(max)!);

  // Follow what's typed or picked. A year half typed is no month to show.
  useEffect(() => {
    const m = monthOf(date);
    if (m) setView(m);
  }, [date]);

  const first = new Date(Date.UTC(view.y, view.m, 1));
  const lead = (first.getUTCDay() + 6) % 7;
  const days = Array.from({ length: 42 }, (_, i) => new Date(Date.UTC(view.y, view.m, 1 - lead + i)));
  const page = (by: number) => {
    const d = new Date(Date.UTC(view.y, view.m + by, 1));
    setView({ y: d.getUTCFullYear(), m: d.getUTCMonth() });
  };
  const atEnd = `${view.y}-${pad(view.m + 1)}` >= max.slice(0, 7);

  return (
    <div className="mt-2">
      <div className="flex h-7 items-center pl-2">
        <span className="flex-1 text-xs font-medium tabular-nums">
          {view.y}年{view.m + 1}月
        </span>
        <IconButton label="上个月" noTip size="sm" icon={<ChevronLeft size={16} />} onClick={() => page(-1)} disabled={view.y <= EARLIEST_YEAR && view.m === 0} />
        <IconButton label="下个月" noTip size="sm" icon={<ChevronRight size={16} />} onClick={() => page(1)} disabled={atEnd} />
      </div>
      <div className="grid grid-cols-7 text-center text-2xs leading-6 text-app-muted">
        {WEEK_HEAD.map((w) => (
          <span key={w}>{w}</span>
        ))}
      </div>
      <div className="grid grid-cols-7 justify-items-center">
        {days.map((d) => {
          const iso = d.toISOString().slice(0, 10);
          const selected = iso === date;
          return (
            <button
              key={iso}
              type="button"
              tabIndex={-1}
              disabled={iso > max}
              aria-pressed={selected}
              aria-label={`${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日`}
              onClick={() => onPick(iso)}
              className={cn(
                "flex h-7 w-8 items-center justify-center rounded-lg text-xs tabular-nums transition-colors duration-fast disabled:pointer-events-none disabled:opacity-30",
                selected
                  ? "bg-app-accent font-medium text-app-on-accent"
                  : cn(
                      "hover:bg-app-hover/10",
                      iso === max ? "font-semibold text-app-accent" : d.getUTCMonth() === view.m ? "text-app-fg" : "text-app-muted",
                    ),
              )}
            >
              {d.getUTCDate()}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function monthOf(date: string): { y: number; m: number } | null {
  const [y, m] = date.split("-").map(Number);
  return y >= EARLIEST_YEAR && m ? { y, m: m - 1 } : null;
}

/** The instant a draft means; null when it's unfinished or can't be. */
function parse(w: Wall, offset: number | null): { at: number; offset: number } | null {
  if (!w.date || !w.time || !monthOf(w.date)) return null;
  const t = fromWall(w, offset);
  return t.at <= Date.now() ? t : null;
}

const pad = (n: number) => String(n).padStart(2, "0");
const wallKey = (w: Wall) => `${w.date} ${w.time}`;

function dateText(w: Wall): string {
  const [y, m, d] = w.date.split("-").map(Number);
  return `${y}年${m}月${d}日`;
}

function shortText(w: Wall): string {
  const [y, m, d] = w.date.split("-").map(Number);
  return `${y}/${m}/${d} ${w.time}`;
}
