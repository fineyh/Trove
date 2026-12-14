/** `peaks` folded to `n` bars, 0–1, scaled to the loudest so quiet rooms still show. */
export function bars(peaks: number[] | undefined, n: number): number[] {
  if (!peaks || peaks.length === 0) return Array(n).fill(0);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * peaks.length) / n);
    const b = Math.max(a + 1, Math.floor(((i + 1) * peaks.length) / n));
    let m = 0;
    for (let j = a; j < b; j++) m = Math.max(m, peaks[j]);
    out.push(m);
  }
  const top = Math.max(...out);
  return top > 0 ? out.map((v) => v / top) : out;
}
