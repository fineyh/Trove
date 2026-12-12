import { ArrowLeft } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { isTauri } from "../../hooks/useIsTauri";
import * as ipc from "../../ipc/client";
import { parseNotes, RELEASES, type Release } from "../../lib/changelog";
import { cn } from "../../lib/cn";
import { useUpdateStore } from "../../stores/update";
import { IconButton } from "../ui/Button";
import { useEscapeLayer } from "../ui/Modal";
import { ReleaseNotes } from "./ReleaseNotes";

function longDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${y}年${m}月${d}日`;
}

/**
 * Every version's notes, one level below 关于 (ADR-068). The version stays in
 * view on the left while its notes scroll by.
 */
export function ChangelogPage({ onBack }: { onBack: () => void }) {
  const info = useUpdateStore((s) => s.info);
  const channel = useUpdateStore((s) => s.channel);
  const [current, setCurrent] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useEscapeLayer(true, onBack);

  useEffect(() => {
    // Arrow keys and Page Down scroll right away.
    scroller.current?.focus({ preventScroll: true });
    if (!isTauri()) return;
    let cancelled = false;
    void ipc
      .appEnvironment()
      .then((e) => !cancelled && setCurrent(e?.version ?? null))
      .catch((e) => console.error("app_environment failed", e));
    return () => {
      cancelled = true;
    };
  }, []);

  // A version that can be installed isn't in the bundled file yet.
  const pending = useMemo<Release | null>(() => {
    if (!info?.available || info.channel !== channel || !info.latestVersion || !info.notes) return null;
    if (RELEASES.some((r) => r.version === info.latestVersion)) return null;
    return { version: info.latestVersion, date: info.date, sections: parseNotes(info.notes) };
  }, [info, channel]);

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-app-border pl-6 pr-14">
        <IconButton label="返回" icon={<ArrowLeft size={18} />} onClick={onBack} />
        <h1 className="text-base font-semibold">更新日志</h1>
      </div>
      <div ref={scroller} tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:outline-none">
        <div className="animate-fade-in divide-y divide-app-border px-8">
          {pending && <Entry release={pending} tag="新版本" accent />}
          {RELEASES.map((r) => (
            <Entry key={r.version} release={r} tag={r.version === current ? "当前版本" : undefined} />
          ))}
        </div>
      </div>
    </div>
  );
}

function Entry({ release, tag, accent = false }: { release: Release; tag?: string; accent?: boolean }) {
  return (
    <article className="flex gap-6 py-8">
      <header className="sticky top-8 flex w-[112px] shrink-0 flex-col items-start self-start">
        <h2 className="max-w-full break-words text-xl font-semibold tabular-nums">{release.version}</h2>
        {release.date && <span className="mt-0.5 text-xs text-app-muted">{longDate(release.date)}</span>}
        {tag && (
          <span
            className={cn(
              "mt-2 rounded-full px-2 text-2xs font-medium leading-5",
              accent ? "bg-app-accent/10 text-app-accent" : "bg-app-hover/[0.06] text-app-secondary",
            )}
          >
            {tag}
          </span>
        )}
      </header>
      <div className="min-w-0 flex-1 pt-2">
        <ReleaseNotes sections={release.sections} />
      </div>
    </article>
  );
}
