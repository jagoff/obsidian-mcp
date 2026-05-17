import type { ObsidianMcpConfig } from "./config.js";

export type RestRequestOptions = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  contentType?: string;
  timeoutMs?: number;
};

export async function obsidianRestRequest(config: ObsidianMcpConfig, options: RestRequestOptions): Promise<{
  status: number;
  ok: boolean;
  contentType: string;
  body: unknown;
}> {
  if (!config.restApiKey) throw new Error("OBSIDIAN_API_KEY is not configured");
  if (config.restInsecureTls) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  const url = new URL(options.path.replace(/^\/+/, ""), `${config.restUrl.replace(/\/+$/, "")}/`);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15000);
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.restApiKey}`,
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      if (typeof options.body === "string") {
        body = options.body;
        headers["Content-Type"] = options.contentType ?? "text/markdown";
      } else {
        body = JSON.stringify(options.body);
        headers["Content-Type"] = options.contentType ?? "application/json";
      }
    }
    const response = await fetch(url, {
      method: options.method ?? "GET",
      headers,
      body,
      signal: controller.signal,
    });
    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text();
    let parsed: unknown = text;
    if (contentType.includes("application/json")) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: response.status, ok: response.ok, contentType, body: parsed };
  } finally {
    clearTimeout(timeout);
  }
}

export async function getRestText(config: ObsidianMcpConfig, path: string): Promise<string> {
  const response = await obsidianRestRequest(config, { path });
  if (!response.ok) throw new Error(`Obsidian REST returned ${response.status}: ${String(response.body)}`);
  return typeof response.body === "string" ? response.body : JSON.stringify(response.body);
}
