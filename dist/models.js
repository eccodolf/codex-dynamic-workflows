import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
export function listCodexModels(opts = {}) {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const cachePath = opts.cachePath ?? process.env.CODEX_MODELS_CACHE ?? path.join(codexHome, "models_cache.json");
    let entries;
    try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        entries = Array.isArray(parsed.models) ? parsed.models : [];
    }
    catch (err) {
        return { available: false, reason: `no model registry at ${cachePath} (${err.message})`, models: [] };
    }
    const models = entries
        .filter((m) => typeof m.slug === "string" && (m.visibility === undefined || m.visibility === "list"))
        .map((m) => ({
        slug: m.slug,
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
export function readConfigDefaultModel(configPath) {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const file = configPath ?? path.join(codexHome, "config.toml");
    try {
        const text = fs.readFileSync(file, "utf8");
        const topLevel = text.split(/^\s*\[/m)[0] ?? "";
        const match = /^\s*model\s*=\s*"([^"]+)"/m.exec(topLevel);
        return match?.[1];
    }
    catch {
        return undefined;
    }
}
