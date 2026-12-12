import { TriangleAlert } from "lucide-react";
import { cn } from "../../lib/cn";
import type { NoteItem, NoteSection } from "../../lib/changelog";

const UPGRADE = "升级说明";

/** One version's notes. Used by the changelog and by 关于 for a pending update. */
export function ReleaseNotes({ sections, compact = false }: { sections: NoteSection[]; compact?: boolean }) {
  return (
    <div className={cn("selectable flex min-w-0 flex-col", compact ? "gap-3" : "gap-6")}>
      {sections.map((s, i) => (
        <section
          key={i}
          className={cn(
            "flex flex-col",
            compact ? "gap-1" : "gap-2",
            // The one part that asks something of the reader.
            s.title === UPGRADE && !compact && "gap-1 rounded-xl bg-app-subtle px-4 py-3",
          )}
        >
          {s.title && (
            <h3 className="flex items-center gap-1.5 text-xs font-medium text-app-muted">
              {s.title === UPGRADE && <TriangleAlert size={14} className="shrink-0 text-app-warning" />}
              {s.title}
            </h3>
          )}
          <ul className={cn("flex flex-col", compact ? "gap-1" : s.items.some((it) => it.name) ? "gap-3" : "gap-2")}>
            {s.items.map((item, j) => (
              <Item key={j} item={item} compact={compact} bullet={s.title !== UPGRADE || s.items.length > 1} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function Item({ item, compact, bullet }: { item: NoteItem; compact: boolean; bullet: boolean }) {
  const size = compact ? "text-xs leading-[18px]" : "text-sm";
  if (item.name && !compact)
    return (
      <li className="flex flex-col">
        <span className="text-sm font-medium text-app-fg">{item.name}</span>
        <span className="text-sm text-app-secondary">{item.text}</span>
      </li>
    );
  return (
    <li className={cn("flex gap-2 text-app-secondary", size)}>
      {bullet && (
        <span aria-hidden className={cn("h-1 w-1 shrink-0 rounded-full bg-app-muted/70", compact ? "mt-[7px]" : "mt-2")} />
      )}
      <span className="min-w-0">
        {item.name && <span className="font-medium text-app-fg">{item.name}：</span>}
        {item.text}
      </span>
    </li>
  );
}
