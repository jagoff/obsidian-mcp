import path from "node:path";
import { normalizeTags, parseFrontmatter, stringifyFrontmatter } from "./frontmatter.js";

export type Heading = {
  level: number;
  title: string;
  line: number;
  anchor: string;
};

export type BlockRef = {
  id: string;
  line: number;
  text: string;
};

export type WikiLink = {
  raw: string;
  target: string;
  display?: string;
  heading?: string;
  block?: string;
  embed: boolean;
  line: number;
};

export type MarkdownLink = {
  raw: string;
  text: string;
  target: string;
  line: number;
};

export type TaskItem = {
  path: string;
  line: number;
  checked: boolean;
  status: string;
  text: string;
  tags: string[];
  due?: string;
};

export function slugHeading(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function extractHeadings(markdown: string): Heading[] {
  const headings: Heading[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i] ?? "");
    if (!match) continue;
    const title = match[2].trim();
    headings.push({ level: match[1].length, title, line: i + 1, anchor: slugHeading(title) });
  }
  return headings;
}

export function extractBlockRefs(markdown: string): BlockRef[] {
  const refs: BlockRef[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = /\^([A-Za-z0-9_-]+)\s*$/.exec(line);
    if (!match) continue;
    refs.push({ id: match[1], line: i + 1, text: line });
  }
  return refs;
}

export function extractInlineTags(markdown: string): string[] {
  const tags = new Set<string>();
  const re = /(^|[\s([>-])#([A-Za-z0-9_/-]+)(?=$|[\s\]).,;:!?])/g;
  for (const match of markdown.matchAll(re)) {
    const tag = match[2]?.replace(/^\/+|\/+$/g, "");
    if (tag) tags.add(tag);
    const parts = tag?.split("/") ?? [];
    for (let i = 1; i < parts.length; i += 1) {
      tags.add(parts.slice(0, i).join("/"));
    }
  }
  return [...tags].sort();
}

export function extractAllTags(markdown: string): string[] {
  const parsed = parseFrontmatter(markdown);
  const tags = new Set<string>(extractInlineTags(parsed.body));
  for (const tag of normalizeTags(parsed.data.tags)) {
    tags.add(tag);
    const parts = tag.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      tags.add(parts.slice(0, i).join("/"));
    }
  }
  return [...tags].sort();
}

export function extractWikiLinks(markdown: string): WikiLink[] {
  const links: WikiLink[] = [];
  const re = /(!?)\[\[([^\]\n]+)\]\]/g;
  for (const match of markdown.matchAll(re)) {
    const raw = match[0];
    const inner = match[2].trim();
    const [targetPart, display] = inner.split("|", 2);
    const blockSplit = targetPart.split("^", 2);
    const headingSplit = blockSplit[0].split("#", 2);
    const target = headingSplit[0].trim();
    links.push({
      raw,
      target,
      display: display?.trim(),
      heading: headingSplit[1]?.trim(),
      block: blockSplit[1]?.trim(),
      embed: match[1] === "!",
      line: lineNumberAt(markdown, match.index ?? 0),
    });
  }
  return links;
}

export function extractMarkdownLinks(markdown: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  const re = /(?<!!)\[([^\]\n]+)\]\(([^)\n]+)\)/g;
  for (const match of markdown.matchAll(re)) {
    const target = match[2].trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue;
    links.push({
      raw: match[0],
      text: match[1],
      target,
      line: lineNumberAt(markdown, match.index ?? 0),
    });
  }
  return links;
}

export function extractTasks(markdown: string, notePath: string): TaskItem[] {
  const tasks: TaskItem[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = /^(\s*)[-*]\s+\[([^\]])\]\s+(.*)$/.exec(line);
    if (!match) continue;
    const status = match[2];
    const text = match[3].trim();
    const due = /(?:📅|due::?)\s*(\d{4}-\d{2}-\d{2})/.exec(text)?.[1];
    tasks.push({
      path: notePath,
      line: i + 1,
      checked: status.toLowerCase() === "x",
      status,
      text,
      tags: extractInlineTags(text),
      due,
    });
  }
  return tasks;
}

export type SectionSelector =
  | { type: "heading"; heading: string }
  | { type: "block"; block: string }
  | { type: "frontmatter"; key: string };

export function findSectionRange(markdown: string, selector: SectionSelector): { start: number; end: number } | null {
  const text = markdown.replace(/\r\n/g, "\n");
  if (selector.type === "frontmatter") {
    const parsed = parseFrontmatter(text);
    if (!parsed.hasFrontmatter || !(selector.key in parsed.data)) return null;
    return { start: 0, end: text.length - parsed.body.length };
  }
  const lines = text.split("\n");
  if (selector.type === "block") {
    for (let i = 0; i < lines.length; i += 1) {
      if (new RegExp(`\\^${escapeRegExp(selector.block)}\\s*$`).test(lines[i] ?? "")) {
        const start = offsetForLine(lines, i);
        return { start, end: start + (lines[i]?.length ?? 0) };
      }
    }
    return null;
  }
  const wanted = selector.heading.trim().replace(/^#+\s*/, "");
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i] ?? "");
    if (!match) continue;
    if (match[2].trim().toLowerCase() !== wanted.toLowerCase()) continue;
    const level = match[1].length;
    let endLine = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = /^(#{1,6})\s+/.exec(lines[j] ?? "");
      if (next && next[1].length <= level) {
        endLine = j;
        break;
      }
    }
    return { start: offsetForLine(lines, i), end: offsetForLine(lines, endLine) };
  }
  return null;
}

export function patchSection(
  markdown: string,
  selector: SectionSelector,
  operation: "append" | "prepend" | "replace",
  content: string,
): string {
  if (selector.type === "frontmatter") {
    const parsed = parseFrontmatter(markdown);
    const data = { ...parsed.data };
    if (operation === "replace") data[selector.key] = content;
    if (operation === "append") data[selector.key] = `${data[selector.key] ?? ""}${content}`;
    if (operation === "prepend") data[selector.key] = `${content}${data[selector.key] ?? ""}`;
    return stringifyFrontmatter(data, parsed.body);
  }
  const range = findSectionRange(markdown, selector);
  if (!range) throw new Error(`Section not found: ${JSON.stringify(selector)}`);
  if (operation === "replace") {
    return `${markdown.slice(0, range.start)}${content}${markdown.slice(range.end)}`;
  }
  if (operation === "prepend") {
    return `${markdown.slice(0, range.start)}${content}\n${markdown.slice(range.start)}`;
  }
  return `${markdown.slice(0, range.end).replace(/\s*$/, "\n")}${content}\n${markdown.slice(range.end).replace(/^\n?/, "")}`;
}

export function replaceTaskLine(
  markdown: string,
  lineNumber: number,
  update: { checked?: boolean; status?: string; text?: string },
): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const idx = lineNumber - 1;
  const line = lines[idx];
  if (!line) throw new Error(`Line ${lineNumber} does not exist`);
  const match = /^(\s*[-*]\s+\[)([^\]])(\]\s+)(.*)$/.exec(line);
  if (!match) throw new Error(`Line ${lineNumber} is not a Markdown task`);
  const status = update.status ?? (update.checked === undefined ? match[2] : update.checked ? "x" : " ");
  const text = update.text ?? match[4];
  lines[idx] = `${match[1]}${status}${match[3]}${text}`;
  return lines.join("\n");
}

export function normalizeNoteTarget(target: string): string {
  const decoded = decodeURIComponent(target.trim());
  return decoded
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\.md$/i, "");
}

export function noteStem(notePath: string): string {
  return path.posix.basename(notePath).replace(/\.md$/i, "");
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function offsetForLine(lines: string[], lineIndex: number): number {
  let offset = 0;
  for (let i = 0; i < lineIndex; i += 1) offset += (lines[i]?.length ?? 0) + 1;
  return offset;
}
