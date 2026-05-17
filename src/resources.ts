import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ObsidianMcpConfig } from "./config.js";
import { VaultManager } from "./vault.js";
import { extractAllTags } from "./markdown.js";
import { parseFrontmatter } from "./frontmatter.js";
import { loadNotes } from "./search.js";

export function registerObsidianResources(server: McpServer, vaults: VaultManager, config: ObsidianMcpConfig): void {
  server.registerResource(
    "obsidian-status",
    "obsidian://status",
    {
      title: "Obsidian MCP status",
      description: "Configured vaults and safety flags.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify({
            defaultVault: config.defaultVault,
            readOnly: config.readOnly,
            deleteEnabled: config.enableDelete,
            vaults: vaults.listVaults().map((vault) => ({ name: vault.name, root: vault.root })),
          }),
        },
      ],
    }),
  );

  server.registerResource(
    "obsidian-tags",
    "obsidian://tags",
    {
      title: "Obsidian tags",
      description: "Vault-wide tag inventory for the default vault.",
      mimeType: "application/json",
    },
    async (uri) => {
      const tags = new Map<string, number>();
      for (const note of await loadNotes(vaults, config.defaultVault)) {
        for (const tag of note.tags) tags.set(tag, (tags.get(tag) ?? 0) + 1);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify([...tags.entries()].map(([tag, count]) => ({ tag, count }))),
          },
        ],
      };
    },
  );

  server.registerResource(
    "obsidian-note",
    new ResourceTemplate("obsidian://vault/{vault}/{+path}", {
      list: undefined,
      complete: {
        vault: () => vaults.listVaults().map((vault) => vault.name),
      },
    }),
    {
      title: "Obsidian note",
      description: "Read a note by vault name and path.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const vault = String(variables.vault);
      const notePath = String(variables.path);
      const read = await vaults.readText(notePath, vault);
      const parsed = parseFrontmatter(read.text);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: read.text,
            _meta: {
              path: read.path,
              frontmatter: parsed.data,
              tags: extractAllTags(read.text),
            },
          },
        ],
      };
    },
  );
}
