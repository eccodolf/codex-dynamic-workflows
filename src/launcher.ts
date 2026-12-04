import * as fs from "node:fs";
import * as path from "node:path";
import { runCommand } from "./world.js";

export interface CodexLaunch {
  command: string;
  argsPrefix: string[];
  source: "override" | "npm" | "path";
  launcher: string;
}
export interface CodexRuntime extends CodexLaunch { version: string; checkedAt: string }
export interface LaunchOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodePath?: string;
  cwd?: string;
}

/** Resolve without invoking a shell or assuming that PowerShell and Win32 agree on codex. */
export function resolveCodexLaunch(options: LaunchOptions = {}): CodexLaunch {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const node = options.nodePath ?? process.execPath;
  const value = (name: string): string | undefined => {
    const key = Object.keys(env).find((k) => k.toUpperCase() === name);
    return key === undefined ? undefined : env[key];
  };
  const npm = (prefix: string, source: CodexLaunch["source"]): CodexLaunch | undefined => {
    const root = path.join(prefix, "node_modules", "@openai", "codex");
    const metadata = path.join(root, "package.json");
    if (!fs.existsSync(metadata)) return undefined;
    let pkg: { name?: string; bin?: string | { codex?: string } };
    try { pkg = JSON.parse(fs.readFileSync(metadata, "utf8")); }
    catch { throw new Error(`Invalid npm Codex package metadata: ${metadata}`); }
    if (pkg.name !== "@openai/codex") throw new Error(`Invalid npm Codex package name at ${metadata}`);
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.codex;
    if (!bin) throw new Error(`npm Codex package has no executable entry: ${metadata}`);
    const entry = path.resolve(root, bin);
    const relative = path.relative(root, entry);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !fs.existsSync(entry)) throw new Error(`npm Codex entry is missing or escapes its package: ${entry}`);
    return { command: node, argsPrefix: [entry], source, launcher: entry };
  };
  const override = value("CODEX_BIN")?.trim();
  if (override) {
    if (/\.[cm]?js$/i.test(override)) return { command: node, argsPrefix: [path.resolve(override)], source: "override", launcher: path.resolve(override) };
    if (/\.ps1$/i.test(override)) {
      const resolved = npm(path.dirname(path.resolve(override)), "override");
      if (resolved) return resolved;
      throw new Error("CODEX_BIN PowerShell shims must belong to the npm Codex package; otherwise use an executable .cmd/.exe or JavaScript entry.");
    }
    return { command: override, argsPrefix: [], source: "override", launcher: override };
  }
  if (platform === "win32") {
    const prefixes = [
      value("NPM_CONFIG_PREFIX"),
      ...(value("PATH") ?? "").split(";"),
      value("APPDATA") ? path.join(value("APPDATA")!, "npm") : undefined,
    ];
    const seen = new Set<string>();
    for (const raw of prefixes) {
      const prefix = raw?.trim().replace(/^"(.*)"$/, "$1");
      if (!prefix || !path.isAbsolute(prefix) || seen.has(prefix.toLowerCase())) continue;
      seen.add(prefix.toLowerCase());
      const resolved = npm(prefix, "npm");
      if (resolved) return resolved;
    }
  }
  return { command: "codex", argsPrefix: [], source: "path", launcher: "codex" };
}

/** Probe the exact launch command once per new run. --version does not generate a model turn. */
export async function prepareCodexRuntime(options: LaunchOptions = {}): Promise<CodexRuntime> {
  const launch = resolveCodexLaunch(options);
  let output: Awaited<ReturnType<typeof runCommand>>;
  try {
    output = await runCommand(options.cwd ?? process.cwd(), launch.command, [...launch.argsPrefix, "--version"], { timeoutMs: 5000, output: { tail: 4096 } });
  } catch (err) {
    throw new Error(`Codex launcher failed to start or report its version (${launch.launcher}): ${(err as Error).message}`);
  }
  const version = /\bcodex(?:-cli)?\s+(\d+\.\d+\.\d+[^\s]*)/i.exec(output.stdout)?.[1];
  if (output.exitCode !== 0 || !version) throw new Error(`Cannot verify Codex CLI version from ${launch.launcher}: ${(output.stderr || output.stdout).slice(0, 400)}`);
  return { ...launch, version, checkedAt: new Date().toISOString() };
}
