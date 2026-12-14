// Small spring for things a finger lets go of: it starts at the finger's
// speed, so there is no seam between dragging and settling.

/** Higher settles faster. */
const W = 20;
const DURATION_S = 0.45;

export const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Critically damped, so it never overshoots on its own. Values and speeds
 * (per second) are lists that move together. Returns a function that stops it.
 */
export function spring(
  from: readonly number[],
  to: readonly number[],
  speed: readonly number[],
  step: (values: number[]) => void,
  done?: () => void,
): () => void {
  if (reducedMotion()) {
    step([...to]);
    done?.();
    return () => {};
  }
  const start = performance.now();
  let frame = requestAnimationFrame(function tick(now) {
    const t = Math.max(0, (now - start) / 1000);
    if (t >= DURATION_S) {
      step([...to]);
      done?.();
      return;
    }
    const decay = Math.exp(-W * t);
    step(
      to.map((end, i) => {
        const a = from[i] - end;
        return end + (a + ((speed[i] ?? 0) + W * a) * t) * decay;
      }),
    );
    frame = requestAnimationFrame(tick);
  });
  return () => cancelAnimationFrame(frame);
}

/** Past the edge a drag gives way less and less. */
export function rubber(over: number, size: number): number {
  const d = Math.abs(over);
  return Math.sign(over) * (1 - 1 / ((d * 0.55) / size + 1)) * size;
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
