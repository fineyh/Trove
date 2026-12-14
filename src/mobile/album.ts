// Several pictures in a row of the conversation, laid out as one block:
// every line is as wide as the block, and no picture is cropped by much.

export interface AlbumRow {
  /** How many pictures are on this line. */
  count: number;
  height: number;
}

/** Pictures on a line, at most: on a phone, and on a wide column. */
const perRow = (width: number) => (width > 480 ? 5 : 4);

/** Very long or wide pictures are cropped to something that fits a line. */
export const tileRatio = (w: number | null, h: number | null) =>
  w && h ? Math.min(1.8, Math.max(0.66, w / h)) : 4 / 3;

/** Breaks the lines so their heights stay closest to one another. */
export function albumRows(ratios: readonly number[], width: number, gap: number): AlbumRow[] {
  const target = Math.min(210, Math.max(120, width * 0.42));
  const n = ratios.length;
  const cost = [0, ...Array<number>(n).fill(Infinity)];
  const from = Array<number>(n + 1).fill(0);
  const height = (a: number, b: number) => {
    let sum = 0;
    for (let i = a; i < b; i++) sum += ratios[i];
    return (width - gap * (b - a - 1)) / sum;
  };
  for (let end = 1; end <= n; end++) {
    for (let start = Math.max(0, end - perRow(width)); start < end; start++) {
      const c = cost[start] + (height(start, end) - target) ** 2;
      if (c < cost[end]) {
        cost[end] = c;
        from[end] = start;
      }
    }
  }
  const rows: AlbumRow[] = [];
  for (let end = n; end > 0; end = from[end]) {
    rows.unshift({ count: end - from[end], height: Math.round(Math.min(height(from[end], end), target * 1.7)) });
  }
  return rows;
}
