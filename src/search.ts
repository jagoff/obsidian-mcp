import path from "node:path";
import { extractAllTags, extractHeadings, extractWikiLinks, noteStem } from "./markdown.js";
import { parseFrontmatter } from "./frontmatter.js";
import type { VaultManager } from "./vault.js";

const notesCache = new Map<string, { notes: NoteRecord[]; timestamp: number }>();
const NOTES_CACHE_TTL = 30_000;

export function invalidateNotesCache(vaultName: string): void {
  notesCache.delete(vaultName);
}

export type NoteRecord = {
  path: string;
  title: string;
  content: string;
  frontmatter: Record<string, unknown>;
  tags: string[];
  headings: ReturnType<typeof extractHeadings>;
  mtime: string;
  size: number;
};

export type SearchHit = {
  path: string;
  title: string;
  score: number;
  matches: number;
  tags: string[];
  snippet: string;
  mtime: string;
};

export async function loadNotes(vaults: VaultManager, vault?: string | null): Promise<NoteRecord[]> {
  const vaultName = vaults.getVault(vault).name;
  const cached = notesCache.get(vaultName);
  if (cached && Date.now() - cached.timestamp < NOTES_CACHE_TTL) return cached.notes;
  const files = await vaults.markdownFiles(vault);
  const records: NoteRecord[] = [];
  for (const file of files) {
    const read = await vaults.readText(file, vault);
    const parsed = parseFrontmatter(read.text);
    records.push({
      path: read.path,
      title: titleFor(read.path, read.text, parsed.data),
      content: read.text,
      frontmatter: parsed.data,
      tags: extractAllTags(read.text),
      headings: extractHeadings(read.text),
      mtime: read.stat.mtime.toISOString(),
      size: read.stat.size,
    });
  }
  notesCache.set(vaultName, { notes: records, timestamp: Date.now() });
  return records;
}

export function searchNotes(
  notes: NoteRecord[],
  options: {
    query: string;
    limit: number;
    contextChars: number;
    caseSensitive?: boolean;
    regex?: boolean;
    tag?: string;
    pathPrefix?: string;
    includeContent?: boolean;
  },
): SearchHit[] {
  const tag = options.tag?.replace(/^#/, "").toLowerCase();
  const prefix = options.pathPrefix?.replace(/^\/+/, "").toLowerCase();
  const filtered = notes.filter((note) => {
    if (tag && !note.tags.some((t) => t.toLowerCase() === tag || t.toLowerCase().startsWith(`${tag}/`))) return false;
    if (prefix && !note.path.toLowerCase().startsWith(prefix)) return false;
    return true;
  });
  const query = options.query.trim();
  if (!query && tag) {
    return filtered.slice(0, options.limit).map((note) => ({
      path: note.path,
      title: note.title,
      score: 1,
      matches: 1,
      tags: note.tags,
      snippet: note.content.slice(0, options.contextChars * 2),
      mtime: note.mtime,
    }));
  }
  const matcher = buildMatcher(query, options);
  const hits: SearchHit[] = [];
  for (const note of filtered) {
    const result = matcher(note);
    if (!result) continue;
    hits.push({
      path: note.path,
      title: note.title,
      score: result.score,
      matches: result.matches,
      tags: note.tags,
      snippet: options.includeContent ? note.content : result.snippet,
      mtime: note.mtime,
    });
  }
  return hits.sort((a, b) => b.score - a.score || b.matches - a.matches || a.path.localeCompare(b.path)).slice(0, options.limit);
}

export function queryNotes(
  notes: NoteRecord[],
  options: {
    tags?: string[];
    folders?: string[];
    linksTo?: string;
    frontmatter?: Record<string, unknown>;
    sortBy?: "path" | "title" | "mtime" | "size";
    sortDirection?: "asc" | "desc";
    limit: number;
  },
): Array<Omit<NoteRecord, "content"> & { links: string[] }> {
  const tags = (options.tags ?? []).map((t) => t.replace(/^#/, "").toLowerCase());
  const folders = (options.folders ?? []).map((f) => f.replace(/^\/+/, "").toLowerCase());
  const linksTo = options.linksTo?.replace(/\.md$/i, "").toLowerCase();
  const rows = notes
    .filter((note) => {
      if (tags.length > 0 && !tags.every((tag) => note.tags.some((t) => t.toLowerCase() === tag || t.toLowerCase().startsWith(`${tag}/`)))) return false;
      if (folders.length > 0 && !folders.some((folder) => note.path.toLowerCase().startsWith(folder))) return false;
      if (options.frontmatter) {
        for (const [key, expected] of Object.entries(options.frontmatter)) {
          if (!frontmatterMatches(note.frontmatter[key], expected)) return false;
        }
      }
      if (linksTo) {
        const links = extractWikiLinks(note.content).map((link) => link.target.replace(/\.md$/i, "").toLowerCase());
        if (!links.includes(linksTo) && !links.includes(noteStem(`${linksTo}.md`).toLowerCase())) return false;
      }
      return true;
    })
    .map((note) => {
      const { content: _content, ...rest } = note;
      return { ...rest, links: extractWikiLinks(note.content).map((link) => link.target) };
    });
  const sortBy = options.sortBy ?? "path";
  rows.sort((a, b) => {
    const av = a[sortBy];
    const bv = b[sortBy];
    const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv));
    return options.sortDirection === "desc" ? -cmp : cmp;
  });
  return rows.slice(0, options.limit);
}

function buildMatcher(
  query: string,
  options: { contextChars: number; caseSensitive?: boolean; regex?: boolean },
): (note: NoteRecord) => { score: number; matches: number; snippet: string } | null {
  if (options.regex) {
    const flags = options.caseSensitive ? "g" : "gi";
    const re = new RegExp(query, flags);
    return (note) => {
      const matches = [...note.content.matchAll(re)];
      if (matches.length === 0) return null;
      const first = matches[0];
      return {
        score: 20 + matches.length,
        matches: matches.length,
        snippet: snippetAround(note.content, first.index ?? 0, String(first[0]).length, options.contextChars),
      };
    };
  }
  const terms = tokenize(query);
  return (note) => {
    const content = options.caseSensitive ? note.content : note.content.toLowerCase();
    const title = options.caseSensitive ? note.title : note.title.toLowerCase();
    const notePath = options.caseSensitive ? note.path : note.path.toLowerCase();
    const wanted = options.caseSensitive ? terms : terms.map((t) => t.toLowerCase());
    let score = 0;
    let matches = 0;
    let firstIndex = -1;
    for (const term of wanted) {
      const contentCount = countOccurrences(content, term);
      if (contentCount === 0 && !title.includes(term) && !notePath.includes(term)) return null;
      matches += contentCount;
      score += contentCount;
      if (title.includes(term)) score += 10;
      if (notePath.includes(term)) score += 4;
      const idx = content.indexOf(term);
      if (idx >= 0 && (firstIndex < 0 || idx < firstIndex)) firstIndex = idx;
    }
    if (wanted.length > 1) {
      const phrase = wanted.join(" ");
      if (content.includes(phrase)) score += 15;
      if (title.includes(phrase)) score += 25;
    }
    return {
      score,
      matches,
      snippet: firstIndex >= 0 ? snippetAround(note.content, firstIndex, wanted[0]?.length ?? 0, options.contextChars) : note.content.slice(0, options.contextChars * 2),
    };
  };
}

function tokenize(query: string): string[] {
  const phrases = [...query.matchAll(/"([^"]+)"/g)].map((m) => m[1].trim()).filter(Boolean);
  const bare = query.replace(/"([^"]+)"/g, " ").split(/\s+/).map((t) => t.trim()).filter(Boolean);
  return [...phrases, ...bare];
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx >= 0) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function snippetAround(text: string, index: number, length: number, contextChars: number): string {
  const start = Math.max(0, index - contextChars);
  const end = Math.min(text.length, index + length + contextChars);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

function titleFor(notePath: string, markdown: string, frontmatter: Record<string, unknown>): string {
  if (typeof frontmatter.title === "string" && frontmatter.title.trim()) return frontmatter.title.trim();
  const heading = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim();
  if (heading) return heading;
  return path.posix.basename(notePath).replace(/\.(md|markdown)$/i, "");
}

function frontmatterMatches(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(actual)) return actual.some((value) => frontmatterMatches(value, expected));
  if (Array.isArray(expected)) return expected.some((value) => frontmatterMatches(actual, value));
  if (typeof expected === "string" && expected.startsWith("/") && expected.endsWith("/")) {
    return new RegExp(expected.slice(1, -1), "i").test(String(actual ?? ""));
  }
  return String(actual ?? "").toLowerCase() === String(expected ?? "").toLowerCase();
}
