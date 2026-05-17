import path from "node:path";

export type VaultSpec = {
  name: string;
  root: string;
};

export type ObsidianMcpConfig = {
  vaults: VaultSpec[];
  defaultVault: string;
  readOnly: boolean;
  enableDelete: boolean;
  maxSearchResults: number;
  pretty: boolean;
  dailyFolder: string;
  dailyPattern: string;
  ragCommand: string;
  restUrl: string;
  restApiKey?: string;
  restInsecureTls: boolean;
  enableCommands: boolean;
  enableUiOpen: boolean;
};

function truthy(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function slugName(input: string): string {
  const base = path.basename(input.replace(/[\\/]+$/, "")) || "vault";
  return base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "vault";
}

function parseVaultPairs(raw: string | undefined): VaultSpec[] {
  if (!raw?.trim()) return [];
  const specs: VaultSpec[] = [];
  for (const part of raw.split(",")) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq > 0) {
      const name = item.slice(0, eq).trim();
      const root = item.slice(eq + 1).trim();
      if (name && root) specs.push({ name, root: path.resolve(root) });
      continue;
    }
    specs.push({ name: slugName(item), root: path.resolve(item) });
  }
  return specs;
}

function parseArgVaults(argv: string[]): VaultSpec[] {
  const specs: VaultSpec[] = [];
  for (const arg of argv) {
    if (!arg || arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    if (eq > 0) {
      const name = arg.slice(0, eq).trim();
      const root = arg.slice(eq + 1).trim();
      if (name && root) specs.push({ name, root: path.resolve(root) });
      continue;
    }
    specs.push({ name: slugName(arg), root: path.resolve(arg) });
  }
  return specs;
}

function uniqueVaults(vaults: VaultSpec[]): VaultSpec[] {
  const out = new Map<string, VaultSpec>();
  for (const spec of vaults) {
    let name = spec.name.trim() || slugName(spec.root);
    let suffix = 2;
    while (out.has(name)) {
      name = `${spec.name}-${suffix}`;
      suffix += 1;
    }
    out.set(name, { name, root: path.resolve(spec.root) });
  }
  return [...out.values()];
}

export function loadConfig(
  argv = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): ObsidianMcpConfig {
  const cliVaults = parseArgVaults(argv);
  const envVaults = parseVaultPairs(env.OBSIDIAN_VAULTS);
  const singleVault = env.OBSIDIAN_VAULT_PATH?.trim()
    ? [{ name: env.OBSIDIAN_VAULT_NAME?.trim() || "default", root: path.resolve(env.OBSIDIAN_VAULT_PATH.trim()) }]
    : [];
  const fallback = [{ name: "cwd", root: process.cwd() }];
  const vaults = uniqueVaults([...cliVaults, ...envVaults, ...singleVault]);
  const resolvedVaults = vaults.length > 0 ? vaults : fallback;
  const defaultVault = env.OBSIDIAN_DEFAULT_VAULT?.trim() || resolvedVaults[0]?.name || "cwd";
  return {
    vaults: resolvedVaults,
    defaultVault,
    readOnly: truthy(env.OBSIDIAN_READ_ONLY),
    enableDelete: truthy(env.OBSIDIAN_ENABLE_DELETE),
    maxSearchResults: Math.max(1, Math.min(Number(env.OBSIDIAN_MAX_SEARCH_RESULTS || 50), 500)),
    pretty: truthy(env.OBSIDIAN_MCP_PRETTY),
    dailyFolder: env.OBSIDIAN_DAILY_FOLDER?.trim() || "00-Inbox",
    dailyPattern: env.OBSIDIAN_DAILY_PATTERN?.trim() || "YYYY-MM-DD.md",
    ragCommand: env.OBSIDIAN_RAG_COMMAND?.trim() || "rag",
    restUrl: env.OBSIDIAN_REST_URL?.trim() || `https://${env.OBSIDIAN_HOST?.trim() || "127.0.0.1"}:${env.OBSIDIAN_PORT?.trim() || "27124"}`,
    restApiKey: env.OBSIDIAN_API_KEY?.trim() || undefined,
    restInsecureTls: truthy(env.OBSIDIAN_REST_INSECURE_TLS) || truthy(env.OBSIDIAN_INSECURE_TLS),
    enableCommands: truthy(env.OBSIDIAN_ENABLE_COMMANDS),
    enableUiOpen: truthy(env.OBSIDIAN_ENABLE_UI_OPEN),
  };
}
