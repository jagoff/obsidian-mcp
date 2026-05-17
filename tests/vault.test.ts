import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { VaultManager } from "../src/vault.js";
import { buildGraph } from "../src/graph.js";
import { loadNotes, searchNotes } from "../src/search.js";

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-test-"));
  await fs.mkdir(path.join(dir, "Projects"), { recursive: true });
  await fs.writeFile(path.join(dir, "Alpha.md"), "# Alpha\nLinks to [[Beta]]\n#tag\n", "utf8");
  await fs.writeFile(path.join(dir, "Beta.md"), "---\ntags: [beta]\n---\n# Beta\ncontent phrase\n", "utf8");
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("VaultManager", () => {
  it("reads, writes, appends and rejects traversal", async () => {
    const vaults = new VaultManager(loadConfig([`test=${dir}`], {}));
    await expect(vaults.readText("../outside.md", "test")).rejects.toThrow(/escapes/);
    await vaults.writeText("Projects/New.md", "# New\n", "test");
    await vaults.appendText("Projects/New.md", "tail", "test");
    const read = await vaults.readText("Projects/New.md", "test");
    expect(read.text).toContain("tail");
  });

  it("searches notes and builds graph context", async () => {
    const vaults = new VaultManager(loadConfig([`test=${dir}`], {}));
    const notes = await loadNotes(vaults, "test");
    const hits = searchNotes(notes, { query: "content phrase", limit: 5, contextChars: 40 });
    expect(hits[0]?.path).toBe("Beta.md");
    const graph = buildGraph(notes);
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: "Alpha.md", target: "Beta.md", unresolved: false }));
  });
});
