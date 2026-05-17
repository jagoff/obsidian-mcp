#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createObsidianMcpServer } from "./index.js";

const config = loadConfig();
const server = createObsidianMcpServer(config);
const transport = new StdioServerTransport();

await server.connect(transport);
