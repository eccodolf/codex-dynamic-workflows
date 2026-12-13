import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { runCommand } from "./world.js";

export interface CodexLaunch {
  command: string;
  argsPrefix: string[];
  source: "override" | "parent" | "npm" | "path";
  launcher: string;
}
export interface CodexRuntime extends CodexLaunch { version: string; checkedAt: string }
export interface LaunchOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodePath?: string;
  cwd?: string;
}

function readParentExecutable(): string | undefined {
  if (process.ppid <= 1) return "";
  const options = { encoding: "utf8", timeout: 10000, windowsHide: true } as const;
  try {
    if (process.platform === "win32") {
      const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      // Check the start times in case Windows has reused the parent PID.
      const script = [
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
        `$parent = Get-Process -Id ${process.ppid} -ErrorAction Stop`,
        `if ($parent.StartTime -lt (Get-Process -Id ${process.pid}).StartTime) { $parent.Path }`,
      ].join("\n");
      return execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], options).trim();
    }
    if (process.platform === "linux") return fs.readlinkSync(`/proc/${process.ppid}/exe`);
    if (process.platform === "darwin") {
      return execFileSync("/bin/ps", ["-ww", "-p", String(process.ppid), "-o", "comm="], options).trim();
    }
  } catch {
    // Let the next execution retry a failed lookup.
    return undefined;
  }
  return "";
}

let parentExecutable: string | undefined;

export function inheritCodexParent(executable: string): void {
  parentExecutable = executable;
}

/** Resolve the executable without shell command lookup. */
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
  // The stdio server keeps the same parent for its lifetime.
  const parent = parentExecutable ??= readParentExecutable();
  if (parent && path.isAbsolute(parent) && /^codex(?:-(?:x86_64|aarch64)-(?:apple-darwin|pc-windows-msvc|unknown-linux-(?:gnu|musl)))?(?:\.exe)?$/i.test(path.basename(parent))) {
    return { command: parent, argsPrefix: [], source: "parent", launcher: parent };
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
