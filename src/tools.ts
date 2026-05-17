import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonResult } from "./result.js";
import type { ObsidianMcpConfig } from "./config.js";
import { VaultManager } from "./vault.js";
import { deleteFrontmatterKeys, parseFrontmatter, stringifyFrontmatter, updateFrontmatter } from "./frontmatter.js";
import {
  escapeRegExp,
  extractAllTags,
  extractBlockRefs,
  extractHeadings,
  extractMarkdownLinks,
  extractTasks,
  extractWikiLinks,
  findSectionRange,
  patchSection,
  replaceTaskLine,
  type SectionSelector,
} from "./markdown.js";
import { invalidateNotesCache, loadNotes, queryNotes, searchNotes } from "./search.js";
import { backlinks, buildGraph, outgoing, shortestPath, traverseGraph, resolveGraphPath } from "./graph.js";
import { diffLines, smartSearch, vaultSuggestions, vaultThemes } from "./intelligence.js";
import { createCanvas, patchCanvas, readCanvasSemantic, relayoutCanvas, type CanvasFile } from "./canvas.js";
import { batchRename, deleteFolder, pruneEmptyDirs, regexReplaceAcrossVault, updateLinksAcrossVault } from "./ops.js";
import { getRestText, obsidianRestRequest } from "./rest.js";

const vaultArg = z.string().optional().describe("Optional configured vault name. Defaults to the server default vault.");
const pathArg = z.string().describe("Vault-relative path. Absolute paths and traversal are rejected.");
const frontmatterArg = z.record(z.unknown()).optional().describe("YAML frontmatter object.");
const execFileAsync = promisify(execFile);

type ToolShape = z.ZodRawShape;

export function registerObsidianTools(server: McpServer, vaults: VaultManager, config: ObsidianMcpConfig): void {
  vaults.onInvalidate = invalidateNotesCache;
  const pretty = config.pretty;
  const tool = <S extends ToolShape>(
    name: string,
    description: string,
    schema: S,
    handler: (args: z.objectOutputType<S, z.ZodTypeAny>) => Promise<unknown> | unknown,
    annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean } = {},
  ) => {
    (server.tool as any)(
      name,
      description,
      schema,
      {
        readOnlyHint: annotations.readOnlyHint ?? false,
        destructiveHint: annotations.destructiveHint ?? false,
        idempotentHint: annotations.idempotentHint ?? false,
        openWorldHint: false,
      },
      async (args: unknown) => jsonResult(await handler(args as z.objectOutputType<S, z.ZodTypeAny>), pretty),
    );
  };

  tool(
    "obsidian_status",
    "Return server configuration, vault roots, write safety flags, and tool capability summary.",
    {},
    () => ({
      name: "obsidian-mcp-complete",
      version: "0.1.0",
      readOnly: config.readOnly,
      deleteEnabled: config.enableDelete,
      defaultVault: config.defaultVault,
      vaults: vaults.listVaults().map((vault) => ({ name: vault.name, root: vault.root })),
      capabilities: [
        "multi-vault filesystem access",
        "read/write/append/upsert notes",
        "frontmatter and tag management",
        "section/block/frontmatter patching",
        "full-text search with snippets",
        "BM25 smart search and TF-IDF theme mapping",
        "semantic RAG via local obsidian-rag CLI",
        "graph traversal, backlinks, broken links, orphans, shortest path",
        "batch rename, regex replace, link repair, directory pruning",
        "task listing and task line updates",
        "periodic notes, templates, attachments, JSON Canvas auto-layout",
        "optional Obsidian Local REST API bridge for active note, commands, Dataview, JSONLogic",
      ],
    }),
    { readOnlyHint: true },
  );

  tool(
    "obsidian_list_vaults",
    "List configured Obsidian vaults.",
    {},
    () => vaults.listVaults().map((vault) => ({ name: vault.name, root: vault.root, default: vault.name === config.defaultVault })),
    { readOnlyHint: true },
  );

  tool(
    "obsidian_list_files",
    "List files and folders in a vault folder. Supports recursive walks, max depth, and extension filtering.",
    {
      vault: vaultArg,
      folder: z.string().optional().default("."),
      recursive: z.boolean().optional().default(false),
      maxDepth: z.number().int().min(1).max(20).optional().default(4),
      extension: z.string().optional(),
      includeDirectories: z.boolean().optional().default(true),
      limit: z.number().int().min(1).max(5000).optional().default(1000),
      offset: z.number().int().min(0).optional().default(0),
    },
    async (args) => {
      const entries = await vaults.listEntries(args.vault, args);
      const page = entries.slice(args.offset, args.offset + args.limit);
      return { entries: page, total: entries.length, offset: args.offset, truncated: args.offset + args.limit < entries.length };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_read_note",
    "Read a note as raw content, full structured content, a document map, or one section.",
    {
      vault: vaultArg,
      path: pathArg,
      format: z.enum(["content", "full", "document-map", "section"]).optional().default("full"),
      sectionType: z.enum(["heading", "block", "frontmatter"]).optional(),
      section: z.string().optional(),
      includeLinks: z.boolean().optional().default(true),
    },
    async (args) => {
      const read = await vaults.readText(args.path, args.vault);
      if (args.format === "content") return { path: read.path, content: read.text };
      if (args.format === "document-map") return documentMap(read.path, read.text);
      if (args.format === "section") {
        if (!args.sectionType || !args.section) throw new Error("sectionType and section are required for format=section");
        const selector = selectorFrom(args.sectionType, args.section);
        const range = findSectionRange(read.text, selector);
        if (!range) return { path: read.path, found: false };
        return { path: read.path, found: true, content: read.text.slice(range.start, range.end) };
      }
      const parsed = parseFrontmatter(read.text);
      return {
        path: read.path,
        content: read.text,
        frontmatter: parsed.data,
        tags: extractAllTags(read.text),
        stat: { size: read.stat.size, mtime: read.stat.mtime.toISOString(), ctime: read.stat.ctime.toISOString() },
        links: args.includeLinks ? { wiki: extractWikiLinks(read.text), markdown: extractMarkdownLinks(read.text) } : undefined,
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_read_many",
    "Read multiple notes in one call, optionally truncating content per note.",
    {
      vault: vaultArg,
      paths: z.array(z.string()).min(1).max(100),
      maxChars: z.number().int().min(200).max(100000).optional().default(12000),
      format: z.enum(["content", "full"]).optional().default("content"),
    },
    async (args) => {
      const notes = [];
      for (const notePath of args.paths) {
        const read = await vaults.readText(notePath, args.vault);
        const content = read.text.length > args.maxChars ? `${read.text.slice(0, args.maxChars)}\n...[truncated]` : read.text;
        if (args.format === "full") {
          const parsed = parseFrontmatter(read.text);
          notes.push({ path: read.path, content, frontmatter: parsed.data, tags: extractAllTags(read.text) });
        } else {
          notes.push({ path: read.path, content });
        }
      }
      return { notes };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_search",
    "Search notes by text or regex. Returns ranked snippets and supports tag and folder filters.",
    {
      vault: vaultArg,
      query: z.string().default(""),
      tag: z.string().optional(),
      pathPrefix: z.string().optional(),
      regex: z.boolean().optional().default(false),
      caseSensitive: z.boolean().optional().default(false),
      includeContent: z.boolean().optional().default(false),
      contextChars: z.number().int().min(20).max(2000).optional().default(160),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional().default(0),
    },
    async (args) => {
      const notes = await loadNotes(vaults, args.vault);
      const pageLimit = Math.min(args.limit ?? config.maxSearchResults, config.maxSearchResults);
      const all = searchNotes(notes, { ...args, limit: args.offset + pageLimit });
      return { total: all.length, offset: args.offset, hits: all.slice(args.offset, args.offset + pageLimit) };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_smart_search",
    "BM25-ranked vault search with title/tag/heading boosting and compact snippets.",
    {
      vault: vaultArg,
      query: z.string(),
      contextChars: z.number().int().min(20).max(2000).optional().default(180),
      limit: z.number().int().min(1).max(100).optional().default(20),
      offset: z.number().int().min(0).optional().default(0),
    },
    async (args) => {
      const all = smartSearch(await loadNotes(vaults, args.vault), args.query, args.offset + args.limit, args.contextChars);
      return { total: all.length, offset: args.offset, hits: all.slice(args.offset, args.offset + args.limit) };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_search_paths",
    "Search filenames and vault-relative paths without reading full note bodies.",
    {
      vault: vaultArg,
      query: z.string(),
      extension: z.string().optional(),
      limit: z.number().int().min(1).max(1000).optional().default(100),
    },
    async (args) => {
      const entries = await vaults.listEntries(args.vault, { recursive: true, extension: args.extension, includeDirectories: false });
      const q = args.query.toLowerCase();
      const hits = entries
        .filter((entry) => entry.path.toLowerCase().includes(q) || entry.name.toLowerCase().includes(q))
        .sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path))
        .slice(0, args.limit);
      return { hits, total: hits.length };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_recent_notes",
    "List recently modified notes or files, sorted newest first.",
    {
      vault: vaultArg,
      folder: z.string().optional().default("."),
      extension: z.string().optional().default(".md"),
      limit: z.number().int().min(1).max(1000).optional().default(50),
      offset: z.number().int().min(0).optional().default(0),
    },
    async (args) => {
      const entries = await vaults.listEntries(args.vault, { folder: args.folder, recursive: true, extension: args.extension, includeDirectories: false });
      const sorted = entries.sort((a, b) => b.mtime.localeCompare(a.mtime));
      return { total: sorted.length, offset: args.offset, notes: sorted.slice(args.offset, args.offset + args.limit) };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_vault_stats",
    "Return vault totals, file extensions, top folders, word-count sample, and graph health.",
    { vault: vaultArg, top: z.number().int().min(1).max(50).optional().default(15) },
    async (args) => {
      const entries = await vaults.listEntries(args.vault, { recursive: true, includeDirectories: false });
      const notes = await loadNotes(vaults, args.vault);
      const graph = buildGraph(notes);
      const byExt = countBy(entries, (entry) => entry.extension || "(none)");
      const byFolder = countBy(entries, (entry) => path.posix.dirname(entry.path) || "/");
      const words = notes.reduce((sum, note) => sum + note.content.split(/\s+/).filter(Boolean).length, 0);
      return {
        files: entries.length,
        notes: notes.length,
        words,
        extensions: topCounts(byExt, args.top),
        folders: topCounts(byFolder, args.top),
        graph: {
          nodes: graph.nodes.length,
          edges: graph.edges.length,
          brokenLinks: graph.edges.filter((edge) => edge.unresolved).length,
          orphanBacklinks: graph.nodes.filter((node) => node.inDegree === 0).length,
        },
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_rag_query",
    "Run the local obsidian-rag CLI for true semantic retrieval/LLM answering. Requires rag to be installed and indexed.",
    {
      question: z.string(),
      k: z.number().int().min(1).max(15).optional().default(5),
      folder: z.string().optional(),
      tag: z.string().optional(),
      source: z.string().optional(),
      ragVault: z.string().optional().describe("Optional obsidian-rag vault registry name; independent from this MCP vault name."),
      session: z.string().optional(),
      raw: z.boolean().optional().default(false),
      multi: z.boolean().optional().default(false),
      force: z.boolean().optional().default(false),
      timeoutMs: z.number().int().min(5000).max(300000).optional().default(180000),
    },
    async (args) => {
      const cliArgs = ["query", "-k", String(args.k), "--plain"];
      if (args.folder) cliArgs.push("--folder", args.folder);
      if (args.tag) cliArgs.push("--tag", args.tag);
      if (args.source) cliArgs.push("--source", args.source);
      if (args.ragVault) cliArgs.push("--vault", args.ragVault);
      if (args.session) cliArgs.push("--session", args.session);
      if (args.raw) cliArgs.push("--raw");
      if (args.multi) cliArgs.push("--multi");
      if (args.force) cliArgs.push("--force");
      cliArgs.push(args.question);
      try {
        const { stdout, stderr } = await execFileAsync(config.ragCommand, cliArgs, {
          timeout: args.timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
          env: { ...process.env, NO_COLOR: "1" },
        });
        return { ok: true, command: config.ragCommand, args: cliArgs, answer: stdout.trim(), stderr: stderr.trim() || undefined };
      } catch (error) {
        const err = error as Error & { stdout?: string; stderr?: string; code?: string | number };
        const notFound = err.code === "ENOENT";
        return {
          ok: false,
          command: config.ragCommand,
          args: cliArgs,
          error: notFound
            ? `RAG command '${config.ragCommand}' not found. Install obsidian-rag and ensure it is in PATH, or set OBSIDIAN_RAG_COMMAND to the full path.`
            : err.message,
          code: err.code,
          stdout: err.stdout?.trim(),
          stderr: err.stderr?.trim(),
        };
      }
    },
    { readOnlyHint: true, idempotentHint: false },
  );

  tool(
    "obsidian_query_notes",
    "Structured Dataview-like query over local notes: tags, folders, linksTo, frontmatter equality/regex, sort, limit.",
    {
      vault: vaultArg,
      tags: z.array(z.string()).optional(),
      folders: z.array(z.string()).optional(),
      linksTo: z.string().optional(),
      frontmatter: z.record(z.unknown()).optional(),
      sortBy: z.enum(["path", "title", "mtime", "size"]).optional().default("path"),
      sortDirection: z.enum(["asc", "desc"]).optional().default("asc"),
      limit: z.number().int().min(1).max(500).optional().default(100),
      offset: z.number().int().min(0).optional().default(0),
    },
    async (args) => {
      const all = queryNotes(await loadNotes(vaults, args.vault), { ...args, limit: args.offset + args.limit });
      return { total: all.length, offset: args.offset, notes: all.slice(args.offset, args.offset + args.limit) };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_get_frontmatter",
    "Read YAML frontmatter from a note.",
    { vault: vaultArg, path: pathArg },
    async (args) => {
      const read = await vaults.readText(args.path, args.vault);
      return { path: read.path, frontmatter: parseFrontmatter(read.text).data };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_update_frontmatter",
    "Set, merge, replace, or delete frontmatter keys in a note.",
    {
      vault: vaultArg,
      path: pathArg,
      action: z.enum(["merge", "replace", "delete"]),
      values: frontmatterArg,
      keys: z.array(z.string()).optional(),
    },
    async (args) => {
      const read = await vaults.readText(args.path, args.vault);
      let next: string;
      if (args.action === "delete") next = deleteFrontmatterKeys(read.text, args.keys ?? []);
      else next = updateFrontmatter(read.text, args.values ?? {}, args.action);
      await vaults.writeText(read.path, next, args.vault, { overwrite: true });
      return { path: read.path, frontmatter: parseFrontmatter(next).data };
    },
    { destructiveHint: false, idempotentHint: true },
  );

  tool(
    "obsidian_list_tags",
    "List all tags across the vault with usage counts and sample notes.",
    {
      vault: vaultArg,
      nameRegex: z.string().optional(),
      sampleLimit: z.number().int().min(0).max(20).optional().default(5),
      limit: z.number().int().min(1).max(5000).optional().default(500),
      offset: z.number().int().min(0).optional().default(0),
    },
    async (args) => {
      const re = args.nameRegex ? new RegExp(args.nameRegex, "i") : null;
      const tags = new Map<string, { count: number; samples: string[] }>();
      for (const note of await loadNotes(vaults, args.vault)) {
        for (const tag of note.tags) {
          if (re && !re.test(tag)) continue;
          const entry = tags.get(tag) ?? { count: 0, samples: [] };
          entry.count += 1;
          if (entry.samples.length < args.sampleLimit) entry.samples.push(note.path);
          tags.set(tag, entry);
        }
      }
      const all = [...tags.entries()].map(([tag, info]) => ({ tag, ...info })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
      return { total: all.length, offset: args.offset, tags: all.slice(args.offset, args.offset + args.limit) };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_manage_tags",
    "List, add, remove, or replace frontmatter tags on one note. Inline tags are preserved.",
    {
      vault: vaultArg,
      path: pathArg,
      action: z.enum(["list", "add", "remove", "replace"]),
      tags: z.array(z.string()).optional().default([]),
    },
    async (args) => {
      const read = await vaults.readText(args.path, args.vault);
      const parsed = parseFrontmatter(read.text);
      const current = new Set(extractAllTags(read.text));
      if (args.action === "list") return { path: read.path, tags: [...current].sort() };
      let frontmatterTags = new Set(extractFrontmatterTags(parsed.data.tags));
      if (args.action === "replace") frontmatterTags = new Set(cleanTags(args.tags));
      if (args.action === "add") for (const tag of cleanTags(args.tags)) frontmatterTags.add(tag);
      if (args.action === "remove") for (const tag of cleanTags(args.tags)) frontmatterTags.delete(tag);
      const next = stringifyFrontmatter({ ...parsed.data, tags: [...frontmatterTags].sort() }, parsed.body);
      await vaults.writeText(read.path, next, args.vault, { overwrite: true });
      return { path: read.path, tags: extractAllTags(next), frontmatterTags: [...frontmatterTags].sort() };
    },
    { idempotentHint: true },
  );

  tool(
    "obsidian_create_note",
    "Create a new Markdown note with optional frontmatter and related wiki-links.",
    {
      vault: vaultArg,
      path: pathArg,
      content: z.string().default(""),
      frontmatter: frontmatterArg,
      related: z.array(z.string()).optional().default([]),
      overwrite: z.boolean().optional().default(false),
    },
    async (args) => {
      const body = withRelated(args.content, args.related);
      const text = args.frontmatter ? stringifyFrontmatter(args.frontmatter, body) : body;
      return vaults.writeText(vaults.notePath(args.path), text, args.vault, { overwrite: args.overwrite });
    },
    { destructiveHint: false, idempotentHint: false },
  );

  tool(
    "obsidian_upsert_note",
    "Create or replace a note. Can merge supplied frontmatter with existing frontmatter.",
    {
      vault: vaultArg,
      path: pathArg,
      content: z.string().default(""),
      frontmatter: frontmatterArg,
      mergeFrontmatter: z.boolean().optional().default(true),
    },
    async (args) => {
      const notePath = vaults.notePath(args.path);
      const current = await vaults.readMaybeText(notePath, args.vault);
      let finalFrontmatter = args.frontmatter ?? {};
      if (current && args.mergeFrontmatter) finalFrontmatter = { ...parseFrontmatter(current).data, ...finalFrontmatter };
      const text = Object.keys(finalFrontmatter).length ? stringifyFrontmatter(finalFrontmatter, args.content) : args.content;
      return vaults.writeText(notePath, text, args.vault, { overwrite: true });
    },
    { idempotentHint: true },
  );

  tool(
    "obsidian_append_to_note",
    "Append or prepend Markdown to a note, optionally creating it.",
    {
      vault: vaultArg,
      path: pathArg,
      content: z.string(),
      create: z.boolean().optional().default(false),
      prepend: z.boolean().optional().default(false),
    },
    async (args) => vaults.appendText(vaults.notePath(args.path), args.content, args.vault, args),
    { destructiveHint: false },
  );

  tool(
    "obsidian_patch_note",
    "Patch one heading, block reference, or frontmatter key with append/prepend/replace.",
    {
      vault: vaultArg,
      path: pathArg,
      targetType: z.enum(["heading", "block", "frontmatter"]),
      target: z.string(),
      operation: z.enum(["append", "prepend", "replace"]),
      content: z.string(),
    },
    async (args) => {
      const read = await vaults.readText(args.path, args.vault);
      const next = patchSection(read.text, selectorFrom(args.targetType, args.target), args.operation, args.content);
      await vaults.writeText(read.path, next, args.vault, { overwrite: true });
      return { path: read.path, patched: true };
    },
  );

  tool(
    "obsidian_replace_in_note",
    "Search and replace inside one note. Supports literal or regex matching and replaceAll.",
    {
      vault: vaultArg,
      path: pathArg,
      search: z.string(),
      replace: z.string(),
      regex: z.boolean().optional().default(false),
      caseSensitive: z.boolean().optional().default(false),
      replaceAll: z.boolean().optional().default(false),
    },
    async (args) => {
      const read = await vaults.readText(args.path, args.vault);
      const flags = `${args.replaceAll ? "g" : ""}${args.caseSensitive ? "" : "i"}`;
      const re = new RegExp(args.regex ? args.search : escapeRegExp(args.search), flags);
      let count = 0;
      const next = read.text.replace(re, () => {
        count += 1;
        return args.replace;
      });
      if (count === 0) return { path: read.path, replaced: 0 };
      await vaults.writeText(read.path, next, args.vault, { overwrite: true });
      return { path: read.path, replaced: count };
    },
  );

  tool(
    "obsidian_regex_replace",
    "Regex or literal find-and-replace across the vault with dry-run previews by default.",
    {
      vault: vaultArg,
      search: z.string(),
      replace: z.string(),
      regex: z.boolean().optional().default(true),
      caseSensitive: z.boolean().optional().default(false),
      wholeWord: z.boolean().optional().default(false),
      flexibleWhitespace: z.boolean().optional().default(false),
      pathPrefix: z.string().optional(),
      dryRun: z.boolean().optional().default(true),
      limit: z.number().int().min(1).max(5000).optional().default(1000),
    },
    async (args) => regexReplaceAcrossVault(vaults, args.vault, args),
  );

  tool(
    "obsidian_move_note",
    "Move or rename a note. Optionally rewrites incoming wiki-links and Markdown links.",
    {
      vault: vaultArg,
      from: pathArg,
      to: pathArg,
      overwrite: z.boolean().optional().default(false),
      updateLinks: z.boolean().optional().default(true),
    },
    async (args) => {
      const from = vaults.notePath(args.from);
      const to = vaults.notePath(args.to);
      const moved = await vaults.move(from, to, args.vault, { overwrite: args.overwrite });
      const rewrites = args.updateLinks ? await rewriteIncomingLinks(vaults, args.vault, moved.from, moved.to) : [];
      return { ...moved, rewrites };
    },
  );

  tool(
    "obsidian_update_links",
    "Rewrite incoming wiki-links and Markdown links from one target path to another. Dry-run by default.",
    {
      vault: vaultArg,
      from: pathArg,
      to: pathArg,
      dryRun: z.boolean().optional().default(true),
    },
    async (args) => ({ rewrites: await updateLinksAcrossVault(vaults, args.vault, vaults.notePath(args.from), vaults.notePath(args.to), { dryRun: args.dryRun }) }),
  );

  tool(
    "obsidian_batch_rename",
    "Batch move/rename notes with optional incoming link updates. Dry-run by default.",
    {
      vault: vaultArg,
      moves: z.array(z.object({ from: z.string(), to: z.string() })).min(1).max(500),
      dryRun: z.boolean().optional().default(true),
      overwrite: z.boolean().optional().default(false),
      updateLinks: z.boolean().optional().default(true),
    },
    async (args) => batchRename(vaults, args.vault, args.moves, args),
  );

  tool(
    "obsidian_delete_note",
    "Move a note to .trash/mcp or permanently delete it. Requires OBSIDIAN_ENABLE_DELETE=1 and confirmation.",
    {
      vault: vaultArg,
      path: pathArg,
      confirmation: z.string(),
      permanent: z.boolean().optional().default(false),
    },
    async (args) => vaults.trash(vaults.notePath(args.path), args.vault, args),
    { destructiveHint: true },
  );

  tool(
    "obsidian_delete_folder",
    "Delete a folder recursively or move it to .trash/mcp. Dry-run by default and confirmation is required for real deletes.",
    {
      vault: vaultArg,
      folder: z.string(),
      dryRun: z.boolean().optional().default(true),
      permanent: z.boolean().optional().default(false),
      confirmation: z.string().optional(),
    },
    async (args) => deleteFolder(vaults, args.vault, args.folder, args),
    { destructiveHint: true },
  );

  tool(
    "obsidian_prune_empty_dirs",
    "Find and optionally remove empty directories bottom-up, skipping .obsidian, .git, and .trash.",
    {
      vault: vaultArg,
      folder: z.string().optional().default("."),
      dryRun: z.boolean().optional().default(true),
      limit: z.number().int().min(1).max(5000).optional().default(1000),
    },
    async (args) => pruneEmptyDirs(vaults, args.vault, args),
  );

  tool(
    "obsidian_batch_create_notes",
    "Create many notes in one call. Each item reports success or error independently unless stopOnError is true.",
    {
      vault: vaultArg,
      notes: z.array(z.object({ path: z.string(), content: z.string().default(""), frontmatter: z.record(z.unknown()).optional(), overwrite: z.boolean().optional().default(false) })).min(1).max(100),
      stopOnError: z.boolean().optional().default(false),
    },
    async (args) => {
      const results = [];
      for (const note of args.notes) {
        try {
          const text = note.frontmatter ? stringifyFrontmatter(note.frontmatter, note.content) : note.content;
          results.push({ ok: true, ...(await vaults.writeText(vaults.notePath(note.path), text, args.vault, { overwrite: note.overwrite })) });
        } catch (error) {
          results.push({ ok: false, path: note.path, error: error instanceof Error ? error.message : String(error) });
          if (args.stopOnError) break;
        }
      }
      return { results };
    },
    { destructiveHint: false },
  );

  tool(
    "obsidian_batch",
    "Execute multiple filesystem note operations in one call. Operations are best-effort unless stopOnError is true.",
    {
      vault: vaultArg,
      operations: z.array(z.object({
        op: z.enum(["read", "write", "append", "replace", "frontmatter", "move", "delete"]),
        path: z.string().optional(),
        to: z.string().optional(),
        content: z.string().optional(),
        search: z.string().optional(),
        replace: z.string().optional(),
        frontmatter: z.record(z.unknown()).optional(),
        overwrite: z.boolean().optional(),
        confirmation: z.string().optional(),
      })).min(1).max(200),
      stopOnError: z.boolean().optional().default(false),
    },
    async (args) => {
      const results = [];
      for (const operation of args.operations) {
        try {
          if (!operation.path) throw new Error("path is required");
          if (operation.op === "read") {
            results.push({ ok: true, op: operation.op, note: await vaults.readText(operation.path, args.vault) });
          } else if (operation.op === "write") {
            results.push({ ok: true, op: operation.op, ...(await vaults.writeText(vaults.notePath(operation.path!), operation.content ?? "", args.vault, { overwrite: operation.overwrite })) });
          } else if (operation.op === "append") {
            results.push({ ok: true, op: operation.op, ...(await vaults.appendText(vaults.notePath(operation.path!), operation.content ?? "", args.vault, { create: true })) });
          } else if (operation.op === "replace") {
            const read = await vaults.readText(operation.path!, args.vault);
            const next = read.text.replace(new RegExp(escapeRegExp(operation.search ?? ""), "g"), operation.replace ?? "");
            await vaults.writeText(read.path, next, args.vault, { overwrite: true });
            results.push({ ok: true, op: operation.op, path: read.path });
          } else if (operation.op === "frontmatter") {
            const read = await vaults.readText(operation.path!, args.vault);
            await vaults.writeText(read.path, updateFrontmatter(read.text, operation.frontmatter ?? {}, "merge"), args.vault, { overwrite: true });
            results.push({ ok: true, op: operation.op, path: read.path });
          } else if (operation.op === "move") {
            results.push({ ok: true, op: operation.op, ...(await vaults.move(vaults.notePath(operation.path!), vaults.notePath(operation.to ?? ""), args.vault, { overwrite: operation.overwrite })) });
          } else if (operation.op === "delete") {
            results.push({ ok: true, op: operation.op, ...(await vaults.trash(vaults.notePath(operation.path!), args.vault, { confirmation: operation.confirmation })) });
          }
        } catch (error) {
          results.push({ ok: false, op: operation.op, path: operation.path, error: error instanceof Error ? error.message : String(error) });
          if (args.stopOnError) break;
        }
      }
      return { results };
    },
  );

  tool(
    "obsidian_links",
    "Return outgoing links, backlinks, tags, and frontmatter for one note.",
    { vault: vaultArg, path: pathArg },
    async (args) => {
      const notes = await loadNotes(vaults, args.vault);
      const graph = buildGraph(notes);
      const note = notes.find((item) => item.path === vaults.notePath(args.path) || item.path.endsWith(`/${vaults.notePath(args.path)}`));
      return {
        path: args.path,
        outgoing: outgoing(graph, args.path),
        backlinks: backlinks(graph, args.path),
        note: note ? { title: note.title, tags: note.tags, frontmatter: note.frontmatter } : null,
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_get_backlinks",
    "List notes that link to a target note, with line numbers and raw link targets.",
    { vault: vaultArg, path: pathArg },
    async (args) => ({ backlinks: backlinks(buildGraph(await loadNotes(vaults, args.vault)), args.path) }),
    { readOnlyHint: true },
  );

  tool(
    "obsidian_traverse_graph",
    "Walk the note graph from a starting note for N hops in forward, backward, or both directions.",
    {
      vault: vaultArg,
      start: pathArg,
      depth: z.number().int().min(1).max(6).optional().default(2),
      direction: z.enum(["forward", "backward", "both"]).optional().default("both"),
      limit: z.number().int().min(1).max(500).optional().default(100),
    },
    async (args) => traverseGraph(buildGraph(await loadNotes(vaults, args.vault)), args.start, args),
    { readOnlyHint: true },
  );

  tool(
    "obsidian_shortest_path",
    "Find a shortest graph path between two notes.",
    {
      vault: vaultArg,
      from: pathArg,
      to: pathArg,
      maxDepth: z.number().int().min(1).max(10).optional().default(5),
      direction: z.enum(["forward", "backward", "both"]).optional().default("both"),
    },
    async (args) => ({ result: shortestPath(buildGraph(await loadNotes(vaults, args.vault)), args.from, args.to, args) }),
    { readOnlyHint: true },
  );

  tool(
    "obsidian_find_orphans",
    "Find notes with no backlinks, no outgoing links, or neither.",
    {
      vault: vaultArg,
      mode: z.enum(["no-backlinks", "no-outgoing", "isolated"]).optional().default("no-backlinks"),
      limit: z.number().int().min(1).max(1000).optional().default(200),
      offset: z.number().int().min(0).optional().default(0),
    },
    async (args) => {
      const graph = buildGraph(await loadNotes(vaults, args.vault));
      const nodes = graph.nodes.filter((node) => {
        if (args.mode === "no-backlinks") return node.inDegree === 0;
        if (args.mode === "no-outgoing") return node.outDegree === 0;
        return node.inDegree === 0 && node.outDegree === 0;
      });
      return { total: nodes.length, offset: args.offset, nodes: nodes.slice(args.offset, args.offset + args.limit) };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_find_broken_links",
    "List wiki/Markdown links that do not resolve to a note in the vault.",
    { vault: vaultArg, limit: z.number().int().min(1).max(2000).optional().default(500), offset: z.number().int().min(0).optional().default(0) },
    async (args) => {
      const broken = buildGraph(await loadNotes(vaults, args.vault)).edges.filter((edge) => edge.unresolved);
      return { total: broken.length, offset: args.offset, links: broken.slice(args.offset, args.offset + args.limit) };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_graph_stats",
    "Return graph-level stats: node/edge counts, top connected notes, orphans, broken links.",
    { vault: vaultArg, top: z.number().int().min(1).max(50).optional().default(15) },
    async (args) => {
      const graph = buildGraph(await loadNotes(vaults, args.vault));
      const broken = graph.edges.filter((edge) => edge.unresolved);
      const connected = [...graph.nodes].sort((a, b) => b.inDegree + b.outDegree - (a.inDegree + a.outDegree)).slice(0, args.top);
      return {
        nodes: graph.nodes.length,
        edges: graph.edges.length,
        resolvedEdges: graph.edges.length - broken.length,
        brokenLinks: broken.length,
        orphanBacklinks: graph.nodes.filter((node) => node.inDegree === 0).length,
        isolated: graph.nodes.filter((node) => node.inDegree === 0 && node.outDegree === 0).length,
        topConnected: connected,
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_vault_graph",
    "Export the vault link graph as nodes, edges, and adjacency lists.",
    {
      vault: vaultArg,
      includeUnresolved: z.boolean().optional().default(true),
      limit: z.number().int().min(1).max(10000).optional().default(5000),
    },
    async (args) => {
      const graph = buildGraph(await loadNotes(vaults, args.vault));
      const edges = graph.edges.filter((edge) => args.includeUnresolved || !edge.unresolved).slice(0, args.limit);
      const adjacency = new Map<string, string[]>();
      for (const edge of edges) {
        if (edge.unresolved) continue;
        adjacency.set(edge.source, [...(adjacency.get(edge.source) ?? []), edge.target]);
      }
      return {
        nodes: graph.nodes.slice(0, args.limit),
        edges,
        adjacency: Object.fromEntries([...adjacency.entries()].map(([key, value]) => [key, [...new Set(value)].sort()])),
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_vault_themes",
    "Map vault themes with TF-IDF-style term extraction and lightweight clustering.",
    {
      vault: vaultArg,
      limit: z.number().int().min(1).max(100).optional().default(20),
      minFiles: z.number().int().min(1).max(20).optional().default(2),
    },
    async (args) => vaultThemes(await loadNotes(vaults, args.vault), args.limit, args.minFiles),
    { readOnlyHint: true },
  );

  tool(
    "obsidian_vault_suggest",
    "Suggest vault reorganization actions: MOCs, consolidation, archive candidates, and missing tags.",
    {
      vault: vaultArg,
      staleDays: z.number().int().min(30).max(5000).optional().default(365),
      maxSuggestions: z.number().int().min(1).max(200).optional().default(50),
    },
    async (args) => {
      const notes = await loadNotes(vaults, args.vault);
      const themes = vaultThemes(notes, 30, 2).themes;
      return { themes, suggestions: vaultSuggestions(notes, themes, args) };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_diff_notes",
    "Compare two notes or compare a note with supplied text and return a structured line diff.",
    {
      vault: vaultArg,
      leftPath: pathArg,
      rightPath: z.string().optional(),
      rightText: z.string().optional(),
      context: z.number().int().min(0).max(20).optional().default(3),
      maxLines: z.number().int().min(20).max(5000).optional().default(500),
    },
    async (args) => {
      const left = await vaults.readText(args.leftPath, args.vault);
      const right = args.rightText ?? (args.rightPath ? (await vaults.readText(args.rightPath, args.vault)).text : "");
      const diff = diffLines(left.text, right);
      return {
        left: left.path,
        right: args.rightPath ?? "(provided text)",
        changedLines: diff.filter((line) => line.type !== "same").length,
        diff: compactDiff(diff, args.context).slice(0, args.maxLines),
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_list_tasks",
    "List Markdown tasks across the vault with filters for status, tags, folder, and due dates.",
    {
      vault: vaultArg,
      checked: z.boolean().optional(),
      tag: z.string().optional(),
      pathPrefix: z.string().optional(),
      dueBefore: z.string().optional(),
      dueAfter: z.string().optional(),
      limit: z.number().int().min(1).max(2000).optional().default(500),
      offset: z.number().int().min(0).optional().default(0),
    },
    async (args) => {
      const tasks = [];
      for (const note of await loadNotes(vaults, args.vault)) tasks.push(...extractTasks(note.content, note.path));
      const tag = args.tag?.replace(/^#/, "").toLowerCase();
      const prefix = args.pathPrefix?.toLowerCase();
      const filtered = tasks.filter((task) => {
        if (args.checked !== undefined && task.checked !== args.checked) return false;
        if (tag && !task.tags.some((t) => t.toLowerCase() === tag || t.toLowerCase().startsWith(`${tag}/`))) return false;
        if (prefix && !task.path.toLowerCase().startsWith(prefix)) return false;
        if (args.dueBefore && (!task.due || task.due > args.dueBefore)) return false;
        if (args.dueAfter && (!task.due || task.due < args.dueAfter)) return false;
        return true;
      });
      return { total: filtered.length, offset: args.offset, tasks: filtered.slice(args.offset, args.offset + args.limit) };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_update_task",
    "Update one Markdown task by note path and 1-based line number.",
    {
      vault: vaultArg,
      path: pathArg,
      line: z.number().int().min(1),
      checked: z.boolean().optional(),
      status: z.string().length(1).optional(),
      text: z.string().optional(),
    },
    async (args) => {
      const read = await vaults.readText(args.path, args.vault);
      const next = replaceTaskLine(read.text, args.line, args);
      await vaults.writeText(read.path, next, args.vault, { overwrite: true });
      return { path: read.path, line: args.line, updated: true };
    },
    { idempotentHint: true },
  );

  tool(
    "obsidian_daily_note",
    "Read, create, upsert, or append to a daily note using configurable date folder/pattern.",
    {
      vault: vaultArg,
      date: z.string().optional(),
      folder: z.string().optional(),
      pattern: z.string().optional(),
      action: z.enum(["read", "create", "upsert", "append"]).optional().default("read"),
      content: z.string().optional().default(""),
      frontmatter: frontmatterArg,
    },
    async (args) => {
      const date = args.date ?? new Date().toISOString().slice(0, 10);
      const notePath = dailyPath(date, args.folder ?? config.dailyFolder, args.pattern ?? config.dailyPattern);
      if (args.action === "read") return { path: notePath, content: (await vaults.readText(notePath, args.vault)).text };
      if (args.action === "append") return vaults.appendText(notePath, args.content, args.vault, { create: true });
      const text = args.frontmatter ? stringifyFrontmatter(args.frontmatter, args.content) : args.content;
      return vaults.writeText(notePath, text, args.vault, { overwrite: args.action === "upsert" });
    },
  );

  tool(
    "obsidian_periodic_note",
    "Read/create/upsert/append daily, weekly, monthly, quarterly, or yearly notes.",
    {
      vault: vaultArg,
      period: z.enum(["daily", "weekly", "monthly", "quarterly", "yearly"]).optional().default("daily"),
      date: z.string().optional(),
      folder: z.string().optional(),
      action: z.enum(["read", "create", "upsert", "append", "delete"]).optional().default("read"),
      content: z.string().optional().default(""),
      frontmatter: frontmatterArg,
      confirmation: z.string().optional(),
    },
    async (args) => {
      const date = args.date ?? new Date().toISOString().slice(0, 10);
      const notePath = periodicPath(args.period, date, args.folder);
      if (args.action === "read") return { path: notePath, content: (await vaults.readText(notePath, args.vault)).text };
      if (args.action === "append") return vaults.appendText(notePath, args.content, args.vault, { create: true });
      if (args.action === "delete") return vaults.trash(notePath, args.vault, { confirmation: args.confirmation });
      const text = args.frontmatter ? stringifyFrontmatter(args.frontmatter, args.content) : args.content;
      return vaults.writeText(notePath, text, args.vault, { overwrite: args.action === "upsert" });
    },
  );

  tool(
    "obsidian_apply_template",
    "Render a template note into a target note. Replaces {{date}}, {{title}}, {{vault}}, and custom variables.",
    {
      vault: vaultArg,
      templatePath: pathArg,
      targetPath: pathArg,
      variables: z.record(z.string()).optional().default({}),
      overwrite: z.boolean().optional().default(false),
    },
    async (args) => {
      const template = await vaults.readText(args.templatePath, args.vault);
      const target = vaults.notePath(args.targetPath);
      const variables: Record<string, string> = {
        date: new Date().toISOString().slice(0, 10),
        title: path.posix.basename(target).replace(/\.md$/i, ""),
        vault: vaults.getVault(args.vault).name,
        ...args.variables,
      };
      const rendered = template.text.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (_m, key: string) => variables[key] ?? "");
      return vaults.writeText(target, rendered, args.vault, { overwrite: args.overwrite });
    },
  );

  tool(
    "obsidian_list_attachments",
    "List non-Markdown files, useful for images, PDFs, audio, and other embedded assets.",
    {
      vault: vaultArg,
      folder: z.string().optional().default("."),
      extension: z.string().optional(),
      limit: z.number().int().min(1).max(5000).optional().default(1000),
    },
    async (args) => {
      const entries = (await vaults.listEntries(args.vault, { folder: args.folder, recursive: true, extension: args.extension, includeDirectories: false }))
        .filter((entry) => ![".md", ".markdown"].includes(entry.extension.toLowerCase()));
      return { total: entries.length, attachments: entries.slice(0, args.limit) };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_import_attachment",
    "Import a base64-encoded attachment into the vault.",
    {
      vault: vaultArg,
      path: pathArg,
      dataBase64: z.string(),
      overwrite: z.boolean().optional().default(false),
    },
    async (args) => vaults.importBinary(args.path, Buffer.from(args.dataBase64, "base64"), args.vault, { overwrite: args.overwrite }),
  );

  tool(
    "obsidian_canvas_create",
    "Create an Obsidian JSON Canvas from semantic nodes/edges with automatic graph layout.",
    {
      vault: vaultArg,
      path: pathArg,
      nodes: z.array(z.object({
        id: z.string().optional(),
        label: z.string(),
        type: z.enum(["text", "file", "link", "group"]).optional(),
        text: z.string().optional(),
        file: z.string().optional(),
        url: z.string().optional(),
        color: z.string().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
      })).min(1),
      edges: z.array(z.object({ id: z.string().optional(), from: z.string(), to: z.string(), label: z.string().optional(), color: z.string().optional() })).optional().default([]),
      direction: z.enum(["TB", "BT", "LR", "RL"]).optional().default("TB"),
      overwrite: z.boolean().optional().default(false),
    },
    async (args) => {
      const canvas = createCanvas(args.nodes, args.edges, { direction: args.direction });
      const canvasPath = args.path.endsWith(".canvas") ? args.path : `${args.path}.canvas`;
      return { ...(await vaults.writeText(canvasPath, `${JSON.stringify(canvas, null, 2)}\n`, args.vault, { overwrite: args.overwrite })), summary: { nodes: canvas.nodes.length, edges: canvas.edges.length } };
    },
  );

  tool(
    "obsidian_canvas_read",
    "Read an Obsidian JSON Canvas as a compact semantic graph. Includes node/edge counts and raw arrays. Set includeRaw for full JSON.",
    {
      vault: vaultArg,
      path: pathArg,
      includeRaw: z.boolean().optional().default(false),
    },
    async (args) => {
      const canvasPath = args.path.endsWith(".canvas") ? args.path : `${args.path}.canvas`;
      const read = await vaults.readText(canvasPath, args.vault);
      const raw = JSON.parse(read.text) as CanvasFile;
      const nodes = raw.nodes ?? [];
      const edges = raw.edges ?? [];
      return {
        path: read.path,
        summary: { nodeCount: nodes.length, edgeCount: edges.length },
        nodes,
        edges,
        semantic: readCanvasSemantic(raw),
        raw: args.includeRaw ? raw : undefined,
      };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_canvas_patch",
    "Patch a canvas by adding/updating/removing semantic nodes and edges, with optional relayout.",
    {
      vault: vaultArg,
      path: pathArg,
      addNodes: z.array(z.object({
        id: z.string().optional(),
        label: z.string(),
        type: z.enum(["text", "file", "link", "group"]).optional(),
        text: z.string().optional(),
        file: z.string().optional(),
        url: z.string().optional(),
        color: z.string().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
      })).optional(),
      addEdges: z.array(z.object({ id: z.string().optional(), from: z.string(), to: z.string(), label: z.string().optional(), color: z.string().optional() })).optional(),
      updateNodes: z.array(z.object({ match: z.string(), label: z.string().optional(), text: z.string().optional(), file: z.string().optional(), url: z.string().optional(), color: z.string().optional() })).optional(),
      removeNodes: z.array(z.string()).optional(),
      removeEdges: z.array(z.string()).optional(),
      relayout: z.boolean().optional().default(true),
      direction: z.enum(["TB", "BT", "LR", "RL"]).optional().default("TB"),
    },
    async (args) => {
      const canvasPath = args.path.endsWith(".canvas") ? args.path : `${args.path}.canvas`;
      const read = await vaults.readText(canvasPath, args.vault);
      const patched = patchCanvas(JSON.parse(read.text) as CanvasFile, args);
      await vaults.writeText(read.path, `${JSON.stringify(patched.canvas, null, 2)}\n`, args.vault, { overwrite: true });
      return { path: read.path, changes: patched.changes, summary: { nodes: patched.canvas.nodes.length, edges: patched.canvas.edges.length } };
    },
  );

  tool(
    "obsidian_canvas_relayout",
    "Re-layout an existing JSON Canvas with dagre. Dry-run returns the candidate canvas without writing.",
    {
      vault: vaultArg,
      path: pathArg,
      direction: z.enum(["TB", "BT", "LR", "RL"]).optional().default("TB"),
      dryRun: z.boolean().optional().default(true),
    },
    async (args) => {
      const canvasPath = args.path.endsWith(".canvas") ? args.path : `${args.path}.canvas`;
      const read = await vaults.readText(canvasPath, args.vault);
      const canvas = relayoutCanvas(JSON.parse(read.text) as CanvasFile, { direction: args.direction });
      if (!args.dryRun) await vaults.writeText(read.path, `${JSON.stringify(canvas, null, 2)}\n`, args.vault, { overwrite: true });
      return { path: read.path, dryRun: args.dryRun, semantic: readCanvasSemantic(canvas), canvas: args.dryRun ? canvas : undefined };
    },
  );

  tool(
    "obsidian_write_canvas",
    "Create or overwrite an Obsidian .canvas file from nodes and edges.",
    {
      vault: vaultArg,
      path: pathArg,
      nodes: z.array(z.record(z.unknown())).default([]),
      edges: z.array(z.record(z.unknown())).default([]),
      overwrite: z.boolean().optional().default(false),
    },
    async (args) => {
      const canvasPath = args.path.endsWith(".canvas") ? args.path : `${args.path}.canvas`;
      return vaults.writeText(canvasPath, `${JSON.stringify({ nodes: args.nodes, edges: args.edges }, null, 2)}\n`, args.vault, { overwrite: args.overwrite });
    },
  );

  tool(
    "obsidian_rest_status",
    "Check the optional Obsidian Local REST API bridge status.",
    {},
    async () => ({
      configured: Boolean(config.restApiKey),
      url: config.restUrl,
      response: config.restApiKey ? await obsidianRestRequest(config, { path: "/" }) : undefined,
    }),
    { readOnlyHint: true },
  );

  tool(
    "obsidian_rest_request",
    "Escape hatch for Obsidian Local REST API requests. Requires OBSIDIAN_API_KEY.",
    {
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional().default("GET"),
      path: z.string(),
      body: z.unknown().optional(),
      contentType: z.string().optional(),
      timeoutMs: z.number().int().min(1000).max(120000).optional().default(15000),
    },
    async (args) => obsidianRestRequest(config, args),
    { destructiveHint: false },
  );

  tool(
    "obsidian_get_active",
    "Read the note currently active in the Obsidian UI through Local REST API.",
    {},
    async () => ({ content: await getRestText(config, "/active/") }),
    { readOnlyHint: true },
  );

  tool(
    "obsidian_post_active",
    "Append Markdown to the currently active note through Local REST API.",
    { content: z.string() },
    async (args) => obsidianRestRequest(config, { method: "POST", path: "/active/", body: args.content, contentType: "text/markdown" }),
  );

  tool(
    "obsidian_put_active",
    "Replace the currently active note body through Local REST API.",
    { content: z.string() },
    async (args) => obsidianRestRequest(config, { method: "PUT", path: "/active/", body: args.content, contentType: "text/markdown" }),
    { destructiveHint: true },
  );

  tool(
    "obsidian_patch_active",
    "Patch the active note by heading, block reference, or frontmatter key through Local REST API.",
    {
      targetType: z.enum(["heading", "block", "frontmatter"]),
      target: z.string(),
      operation: z.enum(["append", "prepend", "replace"]),
      content: z.string(),
    },
    async (args) => {
      const current = await getRestText(config, "/active/");
      const next = patchSection(current, selectorFrom(args.targetType, args.target), args.operation, args.content);
      return obsidianRestRequest(config, { method: "PUT", path: "/active/", body: next, contentType: "text/markdown" });
    },
  );

  tool(
    "obsidian_delete_active",
    "Delete the active note through Local REST API. Commands/delete must be explicitly enabled by configuration.",
    { confirmation: z.literal("DELETE") },
    async () => {
      if (!config.enableCommands) throw new Error("Set OBSIDIAN_ENABLE_COMMANDS=1 to enable active-note delete.");
      return obsidianRestRequest(config, { method: "DELETE", path: "/active/" });
    },
    { destructiveHint: true },
  );

  tool(
    "obsidian_list_commands",
    "List Obsidian command-palette commands through Local REST API.",
    {},
    async () => {
      if (!config.enableCommands) throw new Error("Set OBSIDIAN_ENABLE_COMMANDS=1 to expose command-palette tooling.");
      return obsidianRestRequest(config, { path: "/commands/" });
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_execute_command",
    "Execute an Obsidian command-palette command by id. Opt-in with OBSIDIAN_ENABLE_COMMANDS=1.",
    { commandId: z.string() },
    async (args) => {
      if (!config.enableCommands) throw new Error("Set OBSIDIAN_ENABLE_COMMANDS=1 to enable command execution.");
      return obsidianRestRequest(config, { method: "POST", path: `/commands/${encodeURIComponent(args.commandId)}/` });
    },
    { destructiveHint: true },
  );

  tool(
    "obsidian_search_dataview",
    "Run a Dataview DQL query through the Obsidian Local REST API search endpoint.",
    { query: z.string(), timeoutMs: z.number().int().min(1000).max(120000).optional().default(30000) },
    async (args) => obsidianRestRequest(config, { method: "POST", path: "/search/", body: { query: args.query, type: "dataview" }, timeoutMs: args.timeoutMs }),
    { readOnlyHint: true },
  );

  tool(
    "obsidian_search_jsonlogic",
    "Run a JSONLogic query through the Obsidian Local REST API search endpoint.",
    { query: z.record(z.unknown()), timeoutMs: z.number().int().min(1000).max(120000).optional().default(30000) },
    async (args) => obsidianRestRequest(config, { method: "POST", path: "/search/", body: { query: args.query, type: "jsonlogic" }, timeoutMs: args.timeoutMs }),
    { readOnlyHint: true },
  );

  tool(
    "obsidian_open_uri",
    "Build an obsidian://open URI for a note. This does not execute OS commands.",
    { vault: vaultArg, path: pathArg },
    (args) => {
      const vault = vaults.getVault(args.vault);
      const file = encodeURIComponent(vaults.notePath(args.path));
      return { uri: `obsidian://open?vault=${encodeURIComponent(vault.name)}&file=${file}` };
    },
    { readOnlyHint: true },
  );

  tool(
    "obsidian_open_in_ui",
    "Open a note in the Obsidian UI via obsidian:// URI. Execution requires OBSIDIAN_ENABLE_UI_OPEN=1.",
    { vault: vaultArg, path: pathArg, execute: z.boolean().optional().default(false) },
    async (args) => {
      const vault = vaults.getVault(args.vault);
      const uri = `obsidian://open?vault=${encodeURIComponent(vault.name)}&file=${encodeURIComponent(vaults.notePath(args.path))}`;
      if (!args.execute) return { uri, executed: false };
      if (!config.enableUiOpen) throw new Error("Set OBSIDIAN_ENABLE_UI_OPEN=1 to allow this tool to open the Obsidian UI.");
      await execFileAsync("open", [uri], { timeout: 5000 });
      return { uri, executed: true };
    },
  );
}

function countBy<T>(items: T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}

function topCounts(counts: Map<string, number>, limit: number): Array<{ key: string; count: number }> {
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .slice(0, limit);
}

function compactDiff(
  diff: Array<{ type: "same" | "removed" | "added"; line?: number; text: string }>,
  context: number,
): Array<{ type: "same" | "removed" | "added"; line?: number; text: string }> {
  if (context === 0) return diff.filter((line) => line.type !== "same");
  const keep = new Set<number>();
  diff.forEach((line, index) => {
    if (line.type === "same") return;
    for (let i = Math.max(0, index - context); i <= Math.min(diff.length - 1, index + context); i += 1) keep.add(i);
  });
  return diff.filter((_line, index) => keep.has(index));
}

function documentMap(notePath: string, markdown: string): unknown {
  const parsed = parseFrontmatter(markdown);
  return {
    path: notePath,
    frontmatterKeys: Object.keys(parsed.data),
    tags: extractAllTags(markdown),
    headings: extractHeadings(markdown),
    blocks: extractBlockRefs(markdown),
    links: { wiki: extractWikiLinks(markdown), markdown: extractMarkdownLinks(markdown) },
  };
}

function selectorFrom(type: "heading" | "block" | "frontmatter", value: string): SectionSelector {
  if (type === "heading") return { type, heading: value };
  if (type === "block") return { type, block: value.replace(/^\^/, "") };
  return { type, key: value };
}

function withRelated(content: string, related: string[]): string {
  if (related.length === 0) return content;
  const links = related.map((item) => `- [[${item.replace(/\.md$/i, "")}]]`).join("\n");
  return `${content.replace(/\s*$/, "\n\n")}## Related\n${links}\n`;
}

function extractFrontmatterTags(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(extractFrontmatterTags);
  if (typeof value === "string") return value.split(/[,\s]+/).filter(Boolean).map((tag) => tag.replace(/^#/, ""));
  return [];
}

function cleanTags(tags: string[]): string[] {
  return tags.map((tag) => tag.trim().replace(/^#/, "")).filter(Boolean);
}

async function rewriteIncomingLinks(vaults: VaultManager, vault: string | undefined, fromPath: string, toPath: string): Promise<Array<{ path: string; changed: number }>> {
  const files = await vaults.markdownFiles(vault);
  const rewrites: Array<{ path: string; changed: number }> = [];
  const fromNoExt = fromPath.replace(/\.md$/i, "");
  const fromBase = path.posix.basename(fromNoExt);
  const toNoExt = toPath.replace(/\.md$/i, "");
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
      await vaults.writeText(read.path, next, vault, { overwrite: true });
      rewrites.push({ path: read.path, changed });
    }
  }
  return rewrites;
}

function dailyPath(date: string, folder: string, pattern: string): string {
  const [year, month, day] = date.split("-");
  const file = pattern
    .replace(/YYYY/g, year ?? "")
    .replace(/MM/g, month ?? "")
    .replace(/DD/g, day ?? "")
    .replace(/\{\{date\}\}/g, date);
  return `${folder.replace(/\/+$/, "")}/${file}`;
}

function periodicPath(period: "daily" | "weekly" | "monthly" | "quarterly" | "yearly", date: string, folder?: string): string {
  const [year, month, day] = date.split("-").map((part) => Number(part));
  const d = new Date(Date.UTC(year, (month || 1) - 1, day || 1));
  if (period === "daily") return `${folder ?? "00-Inbox"}/${date}.md`;
  if (period === "monthly") return `${folder ?? "00-Inbox"}/${date.slice(0, 7)}.md`;
  if (period === "yearly") return `${folder ?? "00-Inbox"}/${String(year).padStart(4, "0")}.md`;
  if (period === "quarterly") {
    const quarter = Math.floor(((month || 1) - 1) / 3) + 1;
    return `${folder ?? "00-Inbox"}/${String(year).padStart(4, "0")}-Q${quarter}.md`;
  }
  return `${folder ?? "00-Inbox"}/${String(year).padStart(4, "0")}-W${isoWeek(d)}.md`;
}

function isoWeek(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return String(week).padStart(2, "0");
}
