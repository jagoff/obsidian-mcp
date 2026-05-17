import YAML from "yaml";

export type FrontmatterParse = {
  data: Record<string, unknown>;
  body: string;
  raw: string | null;
  hasFrontmatter: boolean;
};

const FRONTMATTER_OPEN = "---";

export function parseFrontmatter(markdown: string): FrontmatterParse {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith(`${FRONTMATTER_OPEN}\n`)) {
    return { data: {}, body: markdown, raw: null, hasFrontmatter: false };
  }
  const end = normalized.indexOf("\n---", FRONTMATTER_OPEN.length + 1);
  if (end < 0) {
    return { data: {}, body: markdown, raw: null, hasFrontmatter: false };
  }
  const closeEnd = normalized.indexOf("\n", end + 1);
  const raw = normalized.slice(FRONTMATTER_OPEN.length + 1, end);
  const body = closeEnd >= 0 ? normalized.slice(closeEnd + 1) : "";
  let data: Record<string, unknown> = {};
  try {
    const parsed = YAML.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = {};
  }
  return { data, body, raw, hasFrontmatter: true };
}

export function stringifyFrontmatter(data: Record<string, unknown>, body: string): string {
  const cleaned = Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined),
  );
  if (Object.keys(cleaned).length === 0) {
    return body.startsWith("\n") ? body.slice(1) : body;
  }
  const yaml = YAML.stringify(cleaned).trimEnd();
  return `---\n${yaml}\n---\n${body.replace(/^\n+/, "")}`;
}

export function updateFrontmatter(
  markdown: string,
  updates: Record<string, unknown>,
  mode: "merge" | "replace" = "merge",
): string {
  const parsed = parseFrontmatter(markdown);
  const data = mode === "replace" ? { ...updates } : { ...parsed.data, ...updates };
  return stringifyFrontmatter(data, parsed.body);
}

export function deleteFrontmatterKeys(markdown: string, keys: string[]): string {
  const parsed = parseFrontmatter(markdown);
  const data = { ...parsed.data };
  for (const key of keys) delete data[key];
  return stringifyFrontmatter(data, parsed.body);
}

export function normalizeTags(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(normalizeTags);
  if (typeof value === "string") {
    return value
      .split(/[,\s]+/)
      .map((tag) => tag.trim().replace(/^#/, ""))
      .filter(Boolean);
  }
  return [];
}
