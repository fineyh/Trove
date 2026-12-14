/** Library tile colors. Keys are stored; tuned to sit beside the indigo accent. */
export const LIBRARY_COLORS: Record<string, { bg: string; fg: string }> = {
  indigo: { bg: "#4F6BED", fg: "#ffffff" },
  blue: { bg: "#2F86DE", fg: "#ffffff" },
  teal: { bg: "#139484", fg: "#ffffff" },
  green: { bg: "#3D9A50", fg: "#ffffff" },
  amber: { bg: "#D48C1A", fg: "#ffffff" },
  orange: { bg: "#E26A2C", fg: "#ffffff" },
  red: { bg: "#DB4B4B", fg: "#ffffff" },
  pink: { bg: "#D9488F", fg: "#ffffff" },
  violet: { bg: "#8B5CDB", fg: "#ffffff" },
  slate: { bg: "#5E6878", fg: "#ffffff" },
};

export const DEFAULT_LIBRARY_COLOR = "indigo";

export function libraryColor(key: string | null | undefined) {
  return LIBRARY_COLORS[key ?? ""] ?? LIBRARY_COLORS.blue;
}
