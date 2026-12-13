import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { shortHash, writeFileAtomic } from "./util.js";

export interface WriterPatch {
  agent: string;
  baseHead: string;
  digest: string;
  files: string[];
  violations: string[];
  writes: string[];
}

export function isolationMode(mode: unknown, sandbox: unknown, worldCommands: unknown): "worktree" | undefined {
  if (mode === undefined) return;
  if (mode !== "worktree" || (sandbox !== undefined && sandbox !== "workspace-write") || (worldCommands !== undefined && worldCommands !== "deny")) {
    throw new Error('Worktree isolation requires isolation: "worktree", sandbox: "workspace-write" and world_commands: "deny".');
  }
  return mode;
}

// A caller launched from a Git hook may have pinned Git to another checkout.
export function worktreeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    delete env[key];
  }
  return env;
}

export function git(cwd: string, args: string[], index?: string, input?: Buffer): Buffer {
  const env = worktreeEnv();
  if (index) env.GIT_INDEX_FILE = index;
  return execFileSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, env, input, stdio: "pipe", windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
  });
}

export function assertVisibleIndex(cwd: string, index?: string): void {
  // ls-files -v uses lowercase for assume-unchanged and S for skip-worktree.
  if (/(?:^|\0)[a-zS] /.test(git(cwd, ["ls-files", "-v", "-z"], index).toString())) {
    throw new Error("Cannot verify a Git index with assume-unchanged or skip-worktree entries. Inspect the checkout manually.");
  }
}

export function assertCleanBase(workspace: string, expected?: string): string {
  if (!fs.existsSync(path.join(workspace, ".git"))) throw new Error("Worktree isolation requires a Git checkout root.");
  assertVisibleIndex(workspace);
  const status = git(workspace, ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--ignore-submodules=none"]).toString();
  const head = /^# branch\.oid ([a-f0-9]+)$/m.exec(status)?.[1];
  if (!head || (expected && expected !== head)) throw new Error("Git HEAD is missing or changed since preparation. Prepare a new draft.");
  if (/^[^#\n]/m.test(status)) throw new Error("Worktree isolation requires a clean Git checkout, including untracked files.");
  return head;
}

export function assertExternalStorage(workspace: string, runs: string): void {
  let existing = path.resolve(runs);
  while (path.dirname(existing) !== existing && !fs.existsSync(existing)) existing = path.dirname(existing);
  const relative = path.relative(fs.realpathSync(workspace), fs.realpathSync(existing));
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) {
    throw new Error("Worktree isolation requires run storage outside the checkout.");
  }
}

function privateDir(dir: string, name: string): void {
  const target = path.join(dir, name);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(target).isDirectory()) throw new Error("Expected a private run directory.");
}

export function patchPath(dir: string, patch: Pick<WriterPatch, "digest">): string {
  if (!/^[a-f0-9]{64}$/.test(patch.digest)) throw new Error("Invalid patch digest.");
  return path.join(dir, "patches", patch.digest + ".patch");
}

export function readPatch(dir: string, patch: Pick<WriterPatch, "digest">): Buffer {
  const file = patchPath(dir, patch);
  if (!fs.lstatSync(path.dirname(file)).isDirectory() || !fs.lstatSync(file).isFile()) throw new Error("Expected a regular patch file.");
  const data = fs.readFileSync(file);
  if (createHash("sha256").update(data).digest("hex") !== patch.digest) throw new Error("Saved patch digest mismatch.");
  return data;
}

export function savePatch(dir: string, patch: WriterPatch, data: Buffer): void {
  privateDir(dir, "patches");
  const file = patchPath(dir, patch);
  if (!fs.existsSync(file)) writeFileAtomic(file, data);
  readPatch(dir, patch);
}

const diff = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--ignore-submodules=none"];

export function stagedDiff(cwd: string, baseHead: string, index?: string): Buffer {
  return git(cwd, [...diff, "--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/", baseHead, "--"], index);
}

export function worktreeDiff(dir: string, cwd: string, baseHead: string, confirmed?: Buffer) {
  // Stage a copy so new files are included without disturbing the real index.
  const index = path.join(dir, randomUUID() + ".index");
  const source = git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).toString().trimEnd();
  fs.copyFileSync(source, index, fs.constants.COPYFILE_EXCL);
  try {
    assertVisibleIndex(cwd, index);
    if (confirmed) {
      // Check the disk first. Seeding a deletion could hide a surviving file under new ignore rules.
      git(cwd, ["apply", "--reverse", "--check", "--binary", "--whitespace=nowarn", "-"], index, confirmed);
      // Keep only confirmed additions visible to git add despite those rules.
      git(cwd, ["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], index, confirmed);
    }
    git(cwd, ["add", "-A", "--", "."], index);
    const data = stagedDiff(cwd, baseHead, index);
    const names = git(cwd, [...diff, "--name-only", "-z", baseHead, "--"], index);
    const files = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(names).split("\0").filter(Boolean);
    return { data, files };
  } finally {
    fs.unlinkSync(index);
  }
}

export function collectPatch(dir: string, cwd: string, agent: string, baseHead: string, writes: string[]): WriterPatch {
  const { data, files } = worktreeDiff(dir, cwd, baseHead);
  const fold = (s: string) => process.platform === "win32" ? s.toLowerCase() : s;
  const scopes = writes.map(fold);
  const violations = files.filter(file => {
    const name = fold(file);
    return !scopes.some(scope => scope === "." || scope === name || name.startsWith(scope + "/"));
  });
  const patch = { agent, baseHead, digest: createHash("sha256").update(data).digest("hex"), files, violations, writes };
  savePatch(dir, patch, data);
  return patch;
}

export function writerPath(dir: string, agent: string): string {
  return path.join(dir, "worktrees", shortHash(agent, 16));
}

export function assertWriter(cwd: string, baseHead: string): void {
  const link = path.join(cwd, ".git");
  if (!fs.lstatSync(path.dirname(cwd)).isDirectory() || !fs.lstatSync(cwd).isDirectory() || !fs.lstatSync(link).isFile() ||
      !fs.readFileSync(link).equals(fs.readFileSync(cwd + ".owner")) ||
      git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).toString().trim() !== "HEAD" ||
      git(cwd, ["rev-parse", "HEAD"]).toString().trim() !== baseHead) {
    throw new Error("Writer worktree identity or HEAD changed. Inspect the retained checkout.");
  }
}

export function writerCheckout(dir: string, workspace: string, agent: string, baseHead: string, previous?: WriterPatch): string {
  if (previous && (previous.agent !== agent || previous.baseHead !== baseHead)) throw new Error("Incompatible writer patch.");
  assertExternalStorage(workspace, dir);
  privateDir(dir, "worktrees");
  const cwd = writerPath(dir, agent);
  const data = previous && readPatch(dir, previous);
  const existing = fs.lstatSync(cwd, { throwIfNoEntry: false });
  if (existing) {
    assertWriter(cwd, baseHead);
  } else {
    git(workspace, ["worktree", "add", "--detach", cwd, baseHead]);
    fs.writeFileSync(cwd + ".owner", fs.readFileSync(path.join(cwd, ".git")), { flag: "wx", mode: 0o600 });
    if (data?.length) git(cwd, ["apply", "--binary", "--whitespace=nowarn", "-"], undefined, data);
  }
  if ((existing && !previous) || (previous && collectPatch(dir, cwd, agent, baseHead, previous.writes).digest !== previous.digest)) {
    throw new Error("Writer worktree changed unexpectedly. Inspect the retained checkout before continuing.");
  }
  return cwd;
}
