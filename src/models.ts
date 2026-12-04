import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Codex keeps its own model registry in ~/.codex/models_cache.json (refreshed by codex
 * itself with fetched_at/etag). Reading it is free and account-specific — this is the
 * cheap model list: no process spawns, no tokens.
 */
export interface ModelInfo {
  slug: string;
  display_name?: string;
  description?: string;
  context_window?: number;
}

export interface ModelRegistry {
  available: boolean;
  reason?: string;
  /** model the user's config.toml names as their default */
  defaultModel?: string;
  models: ModelInfo[];
}

interface CacheEntry {
  slug?: string;
  display_name?: string;
  description?: string;
  context_window?: number;
  visibility?: string;
  priority?: number | string;
}

export function listCodexModels(opts: { cachePath?: string; configPath?: string } = {}): ModelRegistry {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const cachePath = opts.cachePath ?? process.env.CODEX_MODELS_CACHE ?? path.join(codexHome, "models_cache.json");
  let entries: CacheEntry[];
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as { models?: CacheEntry[] };
    entries = Array.isArray(parsed.models) ? parsed.models : [];
  } catch (err) {
    return { available: false, reason: `no model registry at ${cachePath} (${(err as Error).message})`, models: [] };
  }
  const models = entries
    .filter((m) => typeof m.slug === "string" && (m.visibility === undefined || m.visibility === "list"))
    .map((m) => ({
      slug: m.slug!,
      display_name: m.display_name,
      description: m.description,
      context_window: typeof m.context_window === "number" ? m.context_window : undefined,
    }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
  if (models.length === 0) {
    return { available: false, reason: `registry at ${cachePath} lists no user-visible models`, models: [] };
  }
  return { available: true, defaultModel: readConfigDefaultModel(opts.configPath), models };
}

/** The first top-level `model = "…"` in codex's config.toml, if any. */
export function readConfigDefaultModel(configPath?: string): string | undefined {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const file = configPath ?? path.join(codexHome, "config.toml");
  try {
    const text = fs.readFileSync(file, "utf8");
    const topLevel = text.split(/^\s*\[/m)[0] ?? "";
    const match = /^\s*model\s*=\s*"([^"]+)"/m.exec(topLevel);
    return match?.[1];
  } catch {
    return undefined;
  }
}
