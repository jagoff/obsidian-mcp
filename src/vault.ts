import fs from "node:fs/promises";
import fssync from "node:fs";
import os from "node:os";
import path from "node:path";
import fg from "fast-glob";
import type { ObsidianMcpConfig, VaultSpec } from "./config.js";

const DEFAULT_IGNORES = [
  ".obsidian/**",
  ".git/**",
  ".trash/**",
  ".stfolder/**",
  ".sync/**",
  "node_modules/**",
];

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".canvas",
  ".json",
  ".base",
  ".csv",
  ".yml",
  ".yaml",
]);

export type VaultFileEntry = {
  path: string;
  name: string;
  type: "file" | "directory";
  size: number;
  mtime: string;
  extension: string;
};

export type ResolvedVault = VaultSpec & {
  realRoot: string;
};

export class VaultManager {
  private readonly vaults = new Map<string, ResolvedVault>();
  onInvalidate?: (vaultName: string) => void;

  constructor(private readonly config: ObsidianMcpConfig) {
    for (const spec of config.vaults) {
      const root = path.resolve(spec.root);
      const realRoot = fssync.existsSync(root) ? fssync.realpathSync(root) : root;
      this.vaults.set(spec.name, { ...spec, root, realRoot });
    }
  }

  listVaults(): ResolvedVault[] {
    return [...this.vaults.values()];
  }

  getVault(name?: string | null): ResolvedVault {
    const key = name?.trim() || this.config.defaultVault;
    const vault = this.vaults.get(key) || this.vaults.values().next().value;
    if (!vault) throw new Error("No vaults configured");
    return vault;
  }

  resolvePath(notePath: string, vaultName?: string | null): { vault: ResolvedVault; absolute: string; relative: string } {
    const vault = this.getVault(vaultName);
    const clean = normalizeRelativePath(notePath);
    const absolute = path.resolve(vault.root, clean);
    assertInsideVault(vault, absolute);
    return { vault, absolute, relative: toPosix(path.relative(vault.root, absolute)) };
  }

  notePath(notePath: string): string {
    const clean = normalizeRelativePath(notePath);
    if (path.posix.extname(clean)) return clean;
    return `${clean}.md`;
  }

  async exists(notePath: string, vaultName?: string | null): Promise<boolean> {
    const resolved = this.resolvePath(notePath, vaultName);
    try {
      await fs.stat(resolved.absolute);
      return true;
    } catch {
      return false;
    }
  }

  async readText(notePath: string, vaultName?: string | null): Promise<{ text: string; path: string; stat: fssync.Stats }> {
    const resolved = this.resolvePath(notePath, vaultName);
    const stat = await fs.stat(resolved.absolute);
    if (stat.isDirectory()) throw new Error(`Path is a directory: ${resolved.relative}`);
    if (!TEXT_EXTENSIONS.has(path.extname(resolved.relative).toLowerCase())) {
      throw new Error(`Refusing to read non-text file as text: ${resolved.relative}`);
    }
    const text = await fs.readFile(resolved.absolute, "utf8");
    return { text, path: resolved.relative, stat };
  }

  async readMaybeText(notePath: string, vaultName?: string | null): Promise<string | null> {
    try {
      return (await this.readText(notePath, vaultName)).text;
    } catch {
      return null;
    }
  }

  async writeText(
    notePath: string,
    text: string,
    vaultName?: string | null,
    options: { overwrite?: boolean; createParents?: boolean } = {},
  ): Promise<{ path: string; bytes: number }> {
    this.assertWritable();
    const resolved = this.resolvePath(notePath, vaultName);
    if (!TEXT_EXTENSIONS.has(path.extname(resolved.relative).toLowerCase())) {
      throw new Error(`Refusing to write non-text file with note writer: ${resolved.relative}`);
    }
    if (!options.overwrite && fssync.existsSync(resolved.absolute)) {
      throw new Error(`File already exists: ${resolved.relative}`);
    }
    if (options.createParents !== false) await fs.mkdir(path.dirname(resolved.absolute), { recursive: true });
    await atomicWrite(resolved.absolute, text);
    this.onInvalidate?.(resolved.vault.name);
    return { path: resolved.relative, bytes: Buffer.byteLength(text, "utf8") };
  }

  async appendText(
    notePath: string,
    text: string,
    vaultName?: string | null,
    options: { create?: boolean; prepend?: boolean } = {},
  ): Promise<{ path: string; bytes: number }> {
    this.assertWritable();
    const resolved = this.resolvePath(notePath, vaultName);
    let current = "";
    if (fssync.existsSync(resolved.absolute)) {
      current = await fs.readFile(resolved.absolute, "utf8");
    } else if (!options.create) {
      throw new Error(`File does not exist: ${resolved.relative}`);
    }
    await fs.mkdir(path.dirname(resolved.absolute), { recursive: true });
    const separator = current && text && !current.endsWith("\n") && !text.startsWith("\n") ? "\n" : "";
    const out = options.prepend ? `${text}${separator}${current}` : `${current}${separator}${text}`;
    await atomicWrite(resolved.absolute, out);
    this.onInvalidate?.(resolved.vault.name);
    return { path: resolved.relative, bytes: Buffer.byteLength(text, "utf8") };
  }

  async move(
    fromPath: string,
    toPath: string,
    vaultName?: string | null,
    options: { overwrite?: boolean } = {},
  ): Promise<{ from: string; to: string }> {
    this.assertWritable();
    const from = this.resolvePath(fromPath, vaultName);
    const to = this.resolvePath(toPath, vaultName);
    if (!fssync.existsSync(from.absolute)) throw new Error(`Source does not exist: ${from.relative}`);
    if (!options.overwrite && fssync.existsSync(to.absolute)) throw new Error(`Destination exists: ${to.relative}`);
    await fs.mkdir(path.dirname(to.absolute), { recursive: true });
    await fs.rename(from.absolute, to.absolute);
    this.onInvalidate?.(from.vault.name);
    return { from: from.relative, to: to.relative };
  }

  async trash(
    notePath: string,
    vaultName?: string | null,
    options: { permanent?: boolean; confirmation?: string } = {},
  ): Promise<{ deleted: boolean; path: string; trashPath?: string; permanent: boolean }> {
    this.assertWritable();
    if (!this.config.enableDelete) {
      throw new Error("Delete is disabled. Set OBSIDIAN_ENABLE_DELETE=1 to enable this tool.");
    }
    const resolved = this.resolvePath(notePath, vaultName);
    if (options.confirmation !== resolved.relative && options.confirmation !== "DELETE") {
      throw new Error(`Confirmation must equal "${resolved.relative}" or "DELETE"`);
    }
    if (options.permanent) {
      await fs.unlink(resolved.absolute);
      this.onInvalidate?.(resolved.vault.name);
      return { deleted: true, path: resolved.relative, permanent: true };
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const trashRel = `.trash/mcp/${stamp}-${path.basename(resolved.relative)}`;
    const trashAbs = path.join(resolved.vault.root, trashRel);
    await fs.mkdir(path.dirname(trashAbs), { recursive: true });
    await fs.rename(resolved.absolute, trashAbs);
    this.onInvalidate?.(resolved.vault.name);
    return { deleted: true, path: resolved.relative, trashPath: trashRel, permanent: false };
  }

  async importBinary(
    filePath: string,
    data: Buffer,
    vaultName?: string | null,
    options: { overwrite?: boolean } = {},
  ): Promise<{ path: string; bytes: number }> {
    this.assertWritable();
    const resolved = this.resolvePath(filePath, vaultName);
    if (!options.overwrite && fssync.existsSync(resolved.absolute)) throw new Error(`File already exists: ${resolved.relative}`);
    await fs.mkdir(path.dirname(resolved.absolute), { recursive: true });
    await atomicWriteBuffer(resolved.absolute, data);
    this.onInvalidate?.(resolved.vault.name);
    return { path: resolved.relative, bytes: data.byteLength };
  }

  async listEntries(
    vaultName?: string | null,
    options: { folder?: string; recursive?: boolean; maxDepth?: number; extension?: string; includeDirectories?: boolean } = {},
  ): Promise<VaultFileEntry[]> {
    const vault = this.getVault(vaultName);
    const folder = normalizeRelativePath(options.folder || ".");
    const base = this.resolvePath(folder, vault.name);
    const depth = options.recursive ? options.maxDepth ?? 20 : 1;
    const pattern = options.recursive ? "**/*" : "*";
    const entries = await fg(pattern, {
      cwd: base.absolute,
      dot: false,
      onlyFiles: false,
      markDirectories: false,
      ignore: DEFAULT_IGNORES,
      deep: depth,
      stats: true,
      followSymbolicLinks: false,
    });
    const out: VaultFileEntry[] = [];
    for (const item of entries) {
      if (typeof item === "string") continue;
      const rel = toPosix(path.join(base.relative === "." ? "" : base.relative, item.path));
      const stats = item.stats;
      if (!stats) continue;
      const isDir = stats.isDirectory();
      if (isDir && options.includeDirectories === false) continue;
      const ext = path.posix.extname(rel);
      if (options.extension && ext.toLowerCase() !== normalizeExtension(options.extension)) continue;
      out.push({
        path: rel,
        name: path.posix.basename(rel),
        type: isDir ? "directory" : "file",
        size: stats.size,
        mtime: stats.mtime.toISOString(),
        extension: ext,
      });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async markdownFiles(vaultName?: string | null): Promise<string[]> {
    const vault = this.getVault(vaultName);
    const files = await fg(["**/*.md", "**/*.markdown"], {
      cwd: vault.root,
      dot: false,
      onlyFiles: true,
      ignore: DEFAULT_IGNORES,
      followSymbolicLinks: false,
    });
    return files.map(toPosix).sort();
  }

  assertWritable(): void {
    if (this.config.readOnly) throw new Error("Server is running in read-only mode.");
  }
}

export function normalizeRelativePath(input: string): string {
  const trimmed = (input || ".").trim().replace(/\\/g, "/");
  if (trimmed.includes("\0")) throw new Error("Path contains NUL byte");
  if (/^[a-zA-Z]:/.test(trimmed)) throw new Error("Absolute drive paths are not allowed");
  const withoutProtocol = trimmed.replace(/^obsidian:\/\//, "");
  const clean = path.posix.normalize(withoutProtocol.replace(/^\/+/, ""));
  if (clean === ".." || clean.startsWith("../") || clean.includes("/../")) {
    throw new Error(`Path escapes vault: ${input}`);
  }
  if (clean === ".") return ".";
  return clean;
}

export function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function assertInsideVault(vault: ResolvedVault, absolute: string): void {
  const normalized = path.resolve(absolute);
  const root = vault.realRoot;
  const check = realpathForExistingParent(normalized);
  const relative = path.relative(root, check);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path escapes vault root: ${absolute}`);
  }
  const parts = toPosix(relative).split("/");
  if (parts.some((part) => [".obsidian", ".git"].includes(part))) {
    throw new Error("Access to vault system directories is blocked");
  }
}

function realpathForExistingParent(target: string): string {
  if (fssync.existsSync(target)) return fssync.realpathSync(target);
  const parent = path.dirname(target);
  if (fssync.existsSync(parent)) return path.join(fssync.realpathSync(parent), path.basename(target));
  return path.join(realpathForExistingParent(parent), path.basename(target));
}

function normalizeExtension(ext: string): string {
  const clean = ext.trim().toLowerCase();
  return clean.startsWith(".") ? clean : `.${clean}`;
}

async function atomicWrite(filePath: string, text: string): Promise<void> {
  await atomicWriteBuffer(filePath, Buffer.from(text, "utf8"));
}

async function atomicWriteBuffer(filePath: string, data: Buffer): Promise<void> {
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmp, data);
  if (os.platform() !== "win32") {
    const handle = await fs.open(tmp, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  await fs.rename(tmp, filePath);
}
