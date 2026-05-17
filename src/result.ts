import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export function jsonResult(data: unknown, pretty = false): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, pretty ? 2 : 0),
      },
    ],
  };
}

export function textResult(text: string): CallToolResult {
  return {
    content: [{ type: "text", text }],
  };
}
