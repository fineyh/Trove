import raw from "../../CHANGELOG.zh-CN.md?raw";

/**
 * The changelog as the app shows it (ADR-068). CHANGELOG.zh-CN.md is bundled,
 * so it always ends at the version that is running and works offline. Notes of
 * a version not installed yet come from the updater in the same format.
 */

export interface NoteItem {
  /** `**Name**：text` splits into a name and its description. */
  name: string | null;
  text: string;
}

export interface NoteSection {
  /** `### 新增` etc.; null for lines before the first heading. */
  title: string | null;
  items: NoteItem[];
}

export interface Release {
  version: string;
  /** `YYYY-MM-DD` */
  date: string | null;
  sections: NoteSection[];
}

const plain = (s: string) => s.replace(/\*\*|`/g, "");

/** One version's notes: `###` headings and `- ` bullets; anything else is a plain item. */
export function parseNotes(text: string): NoteSection[] {
  const sections: NoteSection[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const h = /^#{1,6}\s+(.*)$/.exec(t);
    if (h) {
      sections.push({ title: plain(h[1]), items: [] });
      continue;
    }
    if (sections.length === 0) sections.push({ title: null, items: [] });
    const body = t.replace(/^[-*]\s+/, "");
    const named = /^\*\*(.+?)\*\*\s*[：:]\s*(.+)$/.exec(body);
    sections[sections.length - 1].items.push(
      named ? { name: plain(named[1]), text: plain(named[2]) } : { name: null, text: plain(body) },
    );
  }
  return sections.filter((s) => s.items.length > 0);
}

/** Splits on `## [x.y.z] - date`. `[Unreleased]` has no version number, so it is left out. */
function parseChangelog(text: string): Release[] {
  return text
    .split(/^##\s+/m)
    .slice(1)
    .flatMap((block) => {
      const nl = block.indexOf("\n");
      const head = /^\[?(\d[^\]\s]*)\]?(?:\s*-\s*(\d{4}-\d{2}-\d{2}))?/.exec(block);
      if (!head || nl < 0) return [];
      return [{ version: head[1], date: head[2] ?? null, sections: parseNotes(block.slice(nl + 1)) }];
    })
    .filter((r) => r.sections.length > 0);
}

export const RELEASES: readonly Release[] = parseChangelog(raw);
