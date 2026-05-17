import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import { escapeRegExp } from "./markdown.js";
import type { VaultManager } from "./vault.js";

export type RegexReplaceResult = {
  path: string;
  replacements: number;
  preview?: string;
};

export async function regexReplaceAcrossVault(
  vaults: VaultManager,
  vault: string | undefined,
  options: {
    search: string;
    replace: string;
    regex?: boolean;
    caseSensitive?: boolean;
    wholeWord?: boolean;
    flexibleWhitespace?: boolean;
    pathPrefix?: string;
    dryRun?: boolean;
    limit?: number;
  },
): Promise<{ changed: RegexReplaceResult[]; totalReplacements: number; dryRun: boolean }> {
  const files = await vaults.markdownFiles(vault);
  const pattern = buildSearchPattern(options);
  const flags = `g${options.caseSensitive ? "" : "i"}`;
  const re = new RegExp(pattern, flags);
  const changed: RegexReplaceResult[] = [];
  let totalReplacements = 0;
  for (const file of files) {
    if (options.pathPrefix && !file.toLowerCase().startsWith(options.pathPrefix.toLowerCase())) continue;
    const read = await vaults.readText(file, vault);
    let count = 0;
    const next = read.text.replace(re, (...parts) => {
      count += 1;
      return options.replace;
    });
    if (count === 0) continue;
    totalReplacements += count;
    changed.push({
      path: read.path,
      replacements: count,
      preview: options.dryRun ? previewDiff(read.text, next) : undefined,
    });
    if (!options.dryRun) await vaults.writeText(read.path, next, vault, { overwrite: true });
    if (changed.length >= (options.limit ?? 1000)) break;
  }
  return { changed, totalReplacements, dryRun: options.dryRun ?? true };
}

export async function updateLinksAcrossVault(
  vaults: VaultManager,
  vault: string | undefined,
  fromPath: string,
  toPath: string,
  options: { dryRun?: boolean } = {},
): Promise<Array<{ path: string; changed: number; preview?: string }>> {
  const files = await vaults.markdownFiles(vault);
  const fromNoExt = fromPath.replace(/\.md$/i, "");
  const fromBase = path.posix.basename(fromNoExt);
  const toNoExt = toPath.replace(/\.md$/i, "");
  const rewrites: Array<{ path: string; changed: number; preview?: string }> = [];
  for (const file of files) {
    const read = await vaults.readText(file, vault);
    let changed = 0;
    let next = read.text.replace(/(!?)\[\[([^\]\n]+)\]\]/g, (full, embed: string, inner: string) => {
      const [targetAndSection, display] = inner.split("|", 2);
      const sectionMatch = /([#^].*)$/.exec(targetAndSection);
      const section = sectionMatch?.[1] ?? "";
      const target = targetAndSection.replace(/[#^].*$/, "").trim().replace(/\.md$/i, "");
      if (target !== fromNoExt && target !== fromBase && target !== fromPath) return full;
      changed += 1;
      return `${embed}[[${toNoExt}${section}${display ? `|${display}` : ""}]]`;
    });
    next = next.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (full, label: string, target: string) => {
      const clean = decodeURIComponent(target).replace(/^\.\//, "");
      if (clean !== fromPath && clean !== fromNoExt && clean !== `${fromNoExt}.md`) return full;
      changed += 1;
      return `[${label}](${encodeURI(toPath)})`;
    });
    if (changed > 0) {
      rewrites.push({ path: read.path, changed, preview: options.dryRun ? previewDiff(read.text, next) : undefined });
      if (!options.dryRun) await vaults.writeText(read.path, next, vault, { overwrite: true });
    }
  }
  return rewrites;
}

export async function batchRename(
  vaults: VaultManager,
  vault: string | undefined,
  moves: Array<{ from: string; to: string }>,
  options: { dryRun?: boolean; overwrite?: boolean; updateLinks?: boolean } = {},
): Promise<{ dryRun: boolean; moves: Array<{ from: string; to: string; ok: boolean; error?: string }>; rewrites: Array<{ path: string; changed: number; preview?: string }> }> {
  const results = [];
  const rewrites = [];
  for (const move of moves) {
    try {
      if (!options.dryRun) {
        const result = await vaults.move(vaults.notePath(move.from), vaults.notePath(move.to), vault, { overwrite: options.overwrite });
        results.push({ ...result, ok: true });
        if (options.updateLinks !== false) {
          rewrites.push(...await updateLinksAcrossVault(vaults, vault, result.from, result.to, { dryRun: false }));
        }
      } else {
        vaults.resolvePath(vaults.notePath(move.from), vault);
        vaults.resolvePath(vaults.notePath(move.to), vault);
        results.push({ from: vaults.notePath(move.from), to: vaults.notePath(move.to), ok: true });
        if (options.updateLinks !== false) {
          rewrites.push(...await updateLinksAcrossVault(vaults, vault, vaults.notePath(move.from), vaults.notePath(move.to), { dryRun: true }));
        }
      }
    } catch (error) {
      results.push({ from: move.from, to: move.to, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { dryRun: options.dryRun ?? true, moves: results, rewrites };
}

export async function deleteFolder(
  vaults: VaultManager,
  vault: string | undefined,
  folder: string,
  options: { dryRun?: boolean; permanent?: boolean; confirmation?: string } = {},
): Promise<{ folder: string; entries: number; dryRun: boolean; deleted: boolean; trashPath?: string }> {
  vaults.assertWritable();
  const resolved = vaults.resolvePath(folder, vault);
  if (!fssync.existsSync(resolved.absolute)) throw new Error(`Folder does not exist: ${resolved.relative}`);
  const stat = await fs.stat(resolved.absolute);
  if (!stat.isDirectory()) throw new Error(`Path is not a directory: ${resolved.relative}`);
  if (!options.dryRun && options.confirmation !== resolved.relative && options.confirmation !== "DELETE") {
    throw new Error(`Confirmation must equal "${resolved.relative}" or "DELETE"`);
  }
  const entries = await countEntries(resolved.absolute);
  if (options.dryRun) return { folder: resolved.relative, entries, dryRun: true, deleted: false };
  if (options.permanent) {
    await fs.rm(resolved.absolute, { recursive: true, force: false });
    return { folder: resolved.relative, entries, dryRun: false, deleted: true };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const trashRel = `.trash/mcp/${stamp}-${path.basename(resolved.relative)}`;
  const trash = vaults.resolvePath(trashRel, resolved.vault.name);
  await fs.mkdir(path.dirname(trash.absolute), { recursive: true });
  await fs.rename(resolved.absolute, trash.absolute);
  return { folder: resolved.relative, entries, dryRun: false, deleted: true, trashPath: trash.relative };
}

export async function pruneEmptyDirs(
  vaults: VaultManager,
  vault: string | undefined,
  options: { folder?: string; dryRun?: boolean; limit?: number } = {},
): Promise<{ dryRun: boolean; removed: string[] }> {
  vaults.assertWritable();
  const base = vaults.resolvePath(options.folder ?? ".", vault);
  const removed: string[] = [];
  async function walk(dir: string): Promise<boolean> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    let empty = true;
    for (const entry of entries) {
      if ([".obsidian", ".git", ".trash"].includes(entry.name)) {
        empty = false;
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const childEmpty = await walk(full);
        if (!childEmpty) empty = false;
      } else {
        empty = false;
      }
    }
    if (empty && dir !== base.absolute && removed.length < (options.limit ?? 1000)) {
      const rel = path.relative(base.vault.root, dir).replace(/\\/g, "/");
      removed.push(rel);
      if (!options.dryRun) await fs.rmdir(dir);
      return true;
    }
    return false;
  }
  await walk(base.absolute);
  return { dryRun: options.dryRun ?? true, removed };
}

function buildSearchPattern(options: { search: string; regex?: boolean; wholeWord?: boolean; flexibleWhitespace?: boolean }): string {
  let pattern = options.regex ? options.search : escapeRegExp(options.search);
  if (!options.regex && options.flexibleWhitespace) pattern = pattern.replace(/\\\s+/g, "\\s+").replace(/\s+/g, "\\s+");
  if (options.wholeWord) pattern = `\\b(?:${pattern})\\b`;
  return pattern;
}

function previewDiff(before: string, after: string): string {
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  const out: string[] = [];
  const max = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < max && out.length < 20; i += 1) {
    if (beforeLines[i] !== afterLines[i]) {
      if (beforeLines[i] !== undefined) out.push(`-${beforeLines[i]}`);
      if (afterLines[i] !== undefined) out.push(`+${afterLines[i]}`);
    }
  }
  return out.join("\n");
}

async function countEntries(dir: string): Promise<number> {
  let count = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    count += 1;
    if (entry.isDirectory()) count += await countEntries(path.join(dir, entry.name));
  }
  return count;
}
