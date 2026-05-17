import path from "node:path";
import type { NoteRecord } from "./search.js";
import { extractHeadings } from "./markdown.js";

export type SmartSearchHit = {
  path: string;
  title: string;
  score: number;
  tags: string[];
  snippet: string;
  matchedTerms: string[];
};

export type Theme = {
  id: string;
  label: string;
  keyTerms: string[];
  files: string[];
  folders: string[];
  coherence: number;
  crossFolder: boolean;
};

export type Suggestion = {
  type: "create_moc" | "consolidate" | "archive" | "tag" | "fix_links";
  priority: "high" | "medium" | "low";
  action: string;
  paths: string[];
  reason: string;
};

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "you", "your", "have", "has", "not",
  "una", "uno", "unos", "unas", "para", "por", "con", "que", "del", "los", "las", "como", "pero", "mas", "más",
  "esta", "este", "esto", "sobre", "cuando", "donde", "porque", "todo", "toda", "hay", "sin", "sus", "mis", "tus",
  "note", "notes", "http", "https", "com", "www", "md",
]);

export function smartSearch(notes: NoteRecord[], query: string, limit: number, contextChars: number): SmartSearchHit[] {
  const terms = tokenize(query);
  if (terms.length === 0) return [];
  const docs = notes.map((note) => weightedTerms(note));
  const avgLen = docs.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, docs.length);
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const term of new Set(doc.terms.keys())) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const hits: SmartSearchHit[] = [];
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i];
    const doc = docs[i];
    let score = 0;
    const matchedTerms: string[] = [];
    for (const term of terms) {
      const tf = doc.terms.get(term) ?? 0;
      if (tf <= 0) continue;
      const dfVal = Math.min(df.get(term) ?? 0, notes.length);
      const idf = Math.log(1 + (notes.length - dfVal + 0.5) / (dfVal + 0.5));
      score += idf * ((tf * 2.2) / (tf + 1.2 * (1 - 0.75 + 0.75 * doc.length / Math.max(1, avgLen))));
      matchedTerms.push(term);
    }
    if (matchedTerms.length === 0) continue;
    const phrase = terms.join(" ");
    const normalizedTitle = normalizeText(note.title);
    if (normalizedTitle.includes(phrase)) score += 5;
    for (const tag of note.tags) {
      if (terms.some((term) => normalizeText(tag).includes(term))) score += 2.5;
    }
    hits.push({
      path: note.path,
      title: note.title,
      score: Number(score.toFixed(4)),
      tags: note.tags,
      snippet: snippetFor(note.content, terms, contextChars),
      matchedTerms,
    });
  }
  return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
}

export function vaultThemes(notes: NoteRecord[], limit = 20, minFiles = 2): { themes: Theme[]; orphanCandidates: string[] } {
  const topTermsByNote = notes.map((note) => ({
    note,
    terms: topTerms(note, 12),
  }));
  const themes: Theme[] = [];
  for (const item of topTermsByNote) {
    if (item.terms.length === 0) continue;
    let best: { theme: Theme; score: number } | null = null;
    for (const theme of themes) {
      const overlap = jaccard(new Set(item.terms.slice(0, 8)), new Set(theme.keyTerms.slice(0, 8)));
      if (!best || overlap > best.score) best = { theme, score: overlap };
    }
    if (best && best.score >= 0.25) {
      best.theme.files.push(item.note.path);
      best.theme.keyTerms = mergeTopTerms(best.theme.keyTerms, item.terms);
      best.theme.folders = uniqueFolders(best.theme.files);
      best.theme.crossFolder = best.theme.folders.length > 1;
      best.theme.coherence = Number(((best.theme.coherence + best.score) / 2).toFixed(3));
    } else {
      const files = [item.note.path];
      themes.push({
        id: `theme-${themes.length + 1}`,
        label: labelFromTerms(item.terms),
        keyTerms: item.terms,
        files,
        folders: uniqueFolders(files),
        coherence: 1,
        crossFolder: false,
      });
    }
  }
  const filtered = themes
    .filter((theme) => theme.files.length >= minFiles)
    .map((theme, i) => ({ ...theme, id: `theme-${i + 1}`, label: labelFromTerms(theme.keyTerms) }))
    .sort((a, b) => b.files.length - a.files.length || b.coherence - a.coherence)
    .slice(0, limit);
  const themed = new Set(filtered.flatMap((theme) => theme.files));
  return {
    themes: filtered,
    orphanCandidates: notes.filter((note) => !themed.has(note.path)).map((note) => note.path).slice(0, 100),
  };
}

export function vaultSuggestions(
  notes: NoteRecord[],
  themes: Theme[],
  options: { staleDays?: number; maxSuggestions?: number } = {},
): Suggestion[] {
  const staleCutoff = Date.now() - (options.staleDays ?? 365) * 24 * 60 * 60 * 1000;
  const suggestions: Suggestion[] = [];
  for (const theme of themes) {
    if (theme.files.length >= 5) {
      suggestions.push({
        type: "create_moc",
        priority: "medium",
        action: `Create MOC-${safeTitle(theme.label)}.md linking ${theme.files.length} notes`,
        paths: theme.files,
        reason: `Theme "${theme.label}" has enough related notes to justify a map-of-content note.`,
      });
    }
    if (theme.crossFolder && theme.files.length >= 3) {
      const dominant = dominantFolder(theme.files);
      suggestions.push({
        type: "consolidate",
        priority: "low",
        action: `Review whether ${theme.files.length} "${theme.label}" notes should live closer to ${dominant}/`,
        paths: theme.files,
        reason: `The theme spans ${theme.folders.length} folders: ${theme.folders.join(", ")}.`,
      });
    }
  }
  for (const note of notes) {
    const modified = Date.parse(note.mtime);
    if (Number.isFinite(modified) && modified < staleCutoff && note.path.split("/")[0] !== "04-Archive") {
      suggestions.push({
        type: "archive",
        priority: "low",
        action: `Consider archiving ${note.path}`,
        paths: [note.path],
        reason: `Not modified since ${note.mtime.slice(0, 10)}.`,
      });
    }
    if (note.tags.length === 0 && extractHeadings(note.content).length > 1) {
      suggestions.push({
        type: "tag",
        priority: "low",
        action: `Add tags to ${note.path}`,
        paths: [note.path],
        reason: "The note has structure but no discovered tags.",
      });
    }
  }
  return suggestions.slice(0, options.maxSuggestions ?? 50);
}

export function diffLines(a: string, b: string): Array<{ type: "same" | "removed" | "added"; line?: number; text: string }> {
  const left = a.replace(/\r\n/g, "\n").split("\n");
  const right = b.replace(/\r\n/g, "\n").split("\n");
  const dp: number[][] = Array.from({ length: left.length + 1 }, () => Array(right.length + 1).fill(0));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      dp[i][j] = left[i] === right[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: Array<{ type: "same" | "removed" | "added"; line?: number; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      out.push({ type: "same", line: i + 1, text: left[i] ?? "" });
      i += 1;
      j += 1;
    } else if (j >= right.length || (i < left.length && dp[i + 1][j] >= dp[i][j + 1])) {
      out.push({ type: "removed", line: i + 1, text: left[i] ?? "" });
      i += 1;
    } else {
      out.push({ type: "added", line: j + 1, text: right[j] ?? "" });
      j += 1;
    }
  }
  return out;
}

function weightedTerms(note: NoteRecord): { terms: Map<string, number>; length: number } {
  const terms = new Map<string, number>();
  addWeighted(terms, note.content, 1);
  addWeighted(terms, note.title, 3);
  addWeighted(terms, note.tags.join(" "), 2.5);
  addWeighted(terms, note.headings.map((h) => h.title).join(" "), 2);
  return { terms, length: [...terms.values()].reduce((sum, value) => sum + value, 0) };
}

function addWeighted(target: Map<string, number>, text: string, weight: number): void {
  for (const term of tokenize(text)) target.set(term, (target.get(term) ?? 0) + weight);
}

function topTerms(note: NoteRecord, limit: number): string[] {
  const weighted = weightedTerms(note);
  return [...weighted.terms.entries()]
    .filter(([term]) => term.length > 2 && !/^\d+$/.test(term))
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([term]) => term);
}

function tokenize(text: string): string[] {
  return normalizeText(text)
    .split(/[^a-z0-9áéíóúñü]+/i)
    .map((term) => term.trim())
    .filter((term) => term.length > 2 && !STOPWORDS.has(term));
}

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
}

function snippetFor(content: string, terms: string[], contextChars: number): string {
  const normalized = normalizeText(content);
  const idx = terms.map((term) => normalized.indexOf(term)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, idx - contextChars);
  const end = Math.min(content.length, idx + contextChars);
  return `${start > 0 ? "..." : ""}${content.slice(start, end).replace(/\s+/g, " ").trim()}${end < content.length ? "..." : ""}`;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  const intersection = [...a].filter((item) => b.has(item)).length;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 0 : intersection / union;
}

function mergeTopTerms(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])].slice(0, 12);
}

function labelFromTerms(terms: string[]): string {
  return safeTitle(terms.slice(0, 3).join(" "));
}

function safeTitle(text: string): string {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function uniqueFolders(files: string[]): string[] {
  return [...new Set(files.map((file) => path.posix.dirname(file)).map((folder) => (folder === "." ? "/" : folder)))].sort();
}

function dominantFolder(files: string[]): string {
  const counts = new Map<string, number>();
  for (const file of files) {
    const folder = path.posix.dirname(file);
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "/";
}
