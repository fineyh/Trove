import { cn } from "../../lib/cn";
import type { MediaPayload } from "../../types";

/** One line of the info panel: a small gray icon, a fact, a quieter line under it. */
export function Row({
  icon,
  title,
  sub,
  tip,
  trailing,
  onClick,
}: {
  icon: React.ReactNode;
  title: React.ReactNode;
  sub?: React.ReactNode;
  tip?: string;
  /** At the right end, shown on hover. */
  trailing?: React.ReactNode;
  onClick?: () => void;
}) {
  const body = (
    <>
      <span className="flex h-5 w-4 shrink-0 items-center justify-center text-app-muted">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm leading-5">{title}</span>
        {sub && <span className="text-xs leading-[18px] text-app-secondary">{sub}</span>}
      </span>
      {trailing && (
        <span className="flex h-5 shrink-0 items-center text-app-muted opacity-0 transition-opacity duration-fast group-hover/row:opacity-100 group-focus-visible/row:opacity-100">
          {trailing}
        </span>
      )}
    </>
  );
  const cls = "group/row flex w-full gap-3 rounded-lg px-2 py-2 text-left";
  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      data-tip={tip}
      className={cn(cls, "transition-colors duration-fast hover:bg-app-hover/5 active:bg-app-hover/10")}
    >
      {body}
    </button>
  ) : (
    <div className={cls} data-tip={tip}>
      {body}
    </div>
  );
}

/** A line of short facts. `spaced` sets them apart like a camera readout. */
export function Facts({ items, status, spaced }: { items: (string | null)[]; status?: MediaPayload["status"]; spaced?: boolean }) {
  const shown = items.filter((x): x is string => !!x);
  return (
    <span className={cn("flex flex-wrap items-center tabular-nums", spaced ? "gap-x-3" : "gap-x-1.5")}>
      {shown.map((t, i) => (
        <span key={i} className="flex items-center gap-1.5">
          {!spaced && i > 0 && <span className="text-app-muted">·</span>}
          {t}
        </span>
      ))}
      {status === "offline" && <span className="text-app-warning">· 离线</span>}
      {status === "missing" && <span className="text-app-danger">· 缺失</span>}
    </span>
  );
}
