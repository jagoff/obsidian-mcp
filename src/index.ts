import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerObsidianResources } from "./resources.js";
import { registerObsidianTools } from "./tools.js";
import type { ObsidianMcpConfig } from "./config.js";
import { VaultManager } from "./vault.js";

export function createObsidianMcpServer(config: ObsidianMcpConfig): McpServer {
  const server = new McpServer(
    {
      name: "obsidian-mcp-complete",
      version: "0.1.0",
    },
    {
      instructions: [
        "Local-first Obsidian vault MCP server.",
        "Use read tools for discovery before write tools.",
        "Writes are atomic and path-scoped to configured vault roots.",
        config.readOnly ? "This instance is read-only; write tools will reject changes." : "This instance can write notes when explicitly requested.",
      ].join(" "),
    },
  );
  const vaults = new VaultManager(config);
  registerObsidianResources(server, vaults, config);
  registerObsidianTools(server, vaults, config);
  return server;
}

export type { ObsidianMcpConfig } from "./config.js";
export { loadConfig } from "./config.js";
export { VaultManager } from "./vault.js";
