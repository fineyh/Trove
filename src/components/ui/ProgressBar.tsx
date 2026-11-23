/** Thin accent bar. `value` is 0–100; null pulses for an unknown total. */
export function ProgressBar({ value }: { value: number | null }) {
  return (
    <div className="h-1 overflow-hidden rounded-full bg-app-subtle">
      <div
        className={
          value === null
            ? "h-full w-1/3 animate-pulse rounded-full bg-app-accent"
            : "h-full rounded-full bg-app-accent transition-[width] duration-fast"
        }
        style={value === null ? undefined : { width: `${Math.min(100, value)}%` }}
      />
    </div>
  );
}
