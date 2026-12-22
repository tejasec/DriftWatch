import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { ensureWithinDir, sanitizeSlug } from "./config.js";
import { resolveExecutable } from "./exec.js";

const execFileAsync = promisify(execFile);

export interface GitCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  preserveLeading = false
): Promise<GitCommandResult> {
  const { stdout, stderr } = await execFileAsync(resolveExecutable("git"), [...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    stdout: preserveLeading ? stdout.trimEnd() : stdout.trim(),
    stderr: stderr.trim(),
  };
}

export function buildBranchName(packageName: string, targetVersion: string): string {
  const pkgSlug = sanitizeSlug(packageName).slice(0, 40);
  const verSlug = sanitizeSlug(targetVersion).slice(0, 20);
  return `driftwatch/${pkgSlug}-${verSlug}`;
}

export function buildWorktreePath(
  stateDir: string,
  runId: string,
  packageName: string,
  targetVersion: string
): string {
  const worktreesRoot = resolve(stateDir, "worktrees");
  const leaf = sanitizeSlug(`${runId}-${packageName}-${targetVersion}`).slice(0, 80);
  return ensureWithinDir(worktreesRoot, leaf);
}

export async function isGitRepository(repoPath: string): Promise<boolean> {
  try {
    const res = await runGit(repoPath, ["rev-parse", "--is-inside-work-tree"]);
    return res.stdout === "true";
  } catch {
    return false;
  }
}

export async function getCurrentBranch(repoPath: string): Promise<string> {
  const res = await runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return res.stdout || "main";
}

export async function ensureWorktree(options: {
  readonly repoPath: string;
  readonly stateDir: string;
  readonly runId: string;
  readonly packageName: string;
  readonly targetVersion: string;
  readonly baseBranch: string;
}): Promise<{ readonly worktreePath: string; readonly branchName: string; readonly reused: boolean }> {
  const branchName = buildBranchName(options.packageName, options.targetVersion);
  const worktreePath = buildWorktreePath(
    options.stateDir,
    options.runId,
    options.packageName,
    options.targetVersion
  );
  mkdirSync(resolve(options.stateDir, "worktrees"), { recursive: true });

  if (existsSync(worktreePath) && (await isGitRepository(worktreePath))) {
    return { worktreePath, branchName, reused: true };
  }

  const branchExists = await gitRefExists(options.repoPath, `refs/heads/${branchName}`);
  if (branchExists) {
    await runGit(options.repoPath, ["worktree", "add", worktreePath, branchName]);
  } else {
    const baseExists = await gitRefExists(options.repoPath, `refs/heads/${options.baseBranch}`);
    const startPoint = baseExists ? options.baseBranch : "HEAD";
    await runGit(options.repoPath, ["worktree", "add", "-b", branchName, worktreePath, startPoint]);
  }

  return { worktreePath, branchName, reused: false };
}

async function gitRefExists(repoPath: string, ref: string): Promise<boolean> {
  try {
    await runGit(repoPath, ["show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

export async function getChangedFiles(worktreePath: string): Promise<string[]> {
  const res = await runGit(worktreePath, ["status", "--porcelain"], true);
  if (!res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/^.{2}\s+/, "").trim())
    .filter((entry) => entry.length > 0);
}

export async function commitWorktreeChanges(
  worktreePath: string,
  message: string
): Promise<{ readonly committed: boolean; readonly commitSha: string | null }> {
  const changed = await getChangedFiles(worktreePath);
  if (changed.length === 0) {
    return { committed: false, commitSha: null };
  }
  await runGit(worktreePath, ["add", "-A"]);
  await runGit(worktreePath, [
    "-c",
    "user.name=DriftWatch",
    "-c",
    "user.email=driftwatch@users.noreply.github.com",
    "commit",
    "-m",
    message,
  ]);
  const sha = await runGit(worktreePath, ["rev-parse", "--short", "HEAD"]);
  return { committed: true, commitSha: sha.stdout };
}

export async function removeWorktree(repoPath: string, worktreePath: string): Promise<void> {
  if (!existsSync(worktreePath)) return;
  await runGit(repoPath, ["worktree", "remove", "--force", worktreePath]);
}
