import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FileSubagentSessionStore,
  InMemoryTraceSink,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type SubagentProfile,
  type SubagentSessionRecord,
} from "@future-agi/omega-core";
import { sanitizeSlug } from "../config.js";
import { ensureWorktree, getChangedFiles } from "../git-worktree.js";
import { redactSecrets } from "../logger.js";
import type { NightWatchConfig, PackageCandidate, UpdaterResult } from "../types.js";

export interface TirionProfileContext {
  readonly worktreePath: string;
  readonly sessionId: string;
  readonly resultFile: string;
  readonly candidate: PackageCandidate;
}

export type SubagentProfileFactory = (ctx: TirionProfileContext) => SubagentProfile;

export interface RunUpdaterOptions {
  readonly config: NightWatchConfig;
  readonly runId: string;
  readonly candidate: PackageCandidate;
  readonly existingSessionId?: string | null;
  readonly extraSecrets?: readonly string[];
  readonly profileFactory?: SubagentProfileFactory;
}

export function buildTirionSessionId(runId: string, packageName: string): string {
  const safe = sanitizeSlug(`${runId}-${packageName}`).slice(0, 100);
  // Tirion reserves the `sess_` prefix for its own IDs.
  return `nightwatch-${safe}`.slice(0, 120);
}

export function buildUpdatePrompt(candidate: PackageCandidate): string {
  const vulnNote = candidate.isVulnerable
    ? `Security advisory (${candidate.severity ?? "unknown"}): ${candidate.advisoryTitle ?? "vulnerable dependency"}.`
    : "Routine outdated dependency update.";

  return [
    `Update npm package "${candidate.name}" from "${candidate.currentVersion}" to "${candidate.targetVersion}".`,
    vulnNote,
    "Rules:",
    "1. Update only this dependency (and its lockfile entry) plus any code strictly required to fix breaking changes caused by the upgrade.",
    "2. Run the repository test suite after updating and keep all tests passing.",
    "3. Keep changes minimal, readable, and compliant with SonarQube quality checks (no hardcoded secrets, no unused code, no empty catch blocks).",
    "4. Do NOT commit, push, or open a pull request — the outer Omega gate handles verification and PR creation.",
    "5. End with a short summary of files changed and test results.",
  ].join("\n");
}

export function buildTirionProfile(
  config: NightWatchConfig,
  ctx: TirionProfileContext
): SubagentProfile {
  const args: string[] = [
    "--cd",
    ctx.worktreePath,
    "--prompt",
    "-",
    "--format",
    "result-json",
    "--access",
    config.tirionAccess,
    "--prompt-permission-mode",
    config.tirionPermissionMode,
    "--timeout",
    String(config.tirionTimeoutSec),
    "--session-id",
    ctx.sessionId,
    "--resume-existing",
    "--result-file",
    ctx.resultFile,
  ];
  if (config.tirionAllowNetwork.length > 0) {
    args.push(`--allow-network=${config.tirionAllowNetwork}`);
  }
  if (config.tirionModel.length > 0) {
    args.push("--build-base-model", config.tirionModel);
  }

  return createShellSubagentProfile({
    id: `tirion-${sanitizeSlug(ctx.candidate.name)}`,
    name: `Tirion updater (${ctx.candidate.name})`,
    command: config.tirionBin,
    args,
    timeoutMs: (config.tirionTimeoutSec + 30) * 1000,
    metadata: {
      packageName: ctx.candidate.name,
      targetVersion: ctx.candidate.targetVersion,
      sessionId: ctx.sessionId,
    },
  });
}

function readSummaryFromResultFile(resultFile: string, fallbackStdout: string): string {
  if (existsSync(resultFile)) {
    try {
      const parsed = JSON.parse(readFileSync(resultFile, "utf8")) as {
        readonly finalMessage?: string;
        readonly answer?: string;
        readonly output?: string;
        readonly message?: string;
      };
      const text = parsed.finalMessage ?? parsed.answer ?? parsed.output ?? parsed.message;
      if (typeof text === "string" && text.trim().length > 0) {
        return text.trim().slice(0, 1200);
      }
    } catch {
      return fallbackStdout.trim().slice(0, 1200) || "Completed without parseable result file.";
    }
  }
  return fallbackStdout.trim().slice(0, 1200) || "Completed without stdout output.";
}

function mapSessionStatus(session: SubagentSessionRecord): UpdaterResult["status"] {
  if (session.status === "succeeded") return "succeeded";
  if (session.status === "timed_out") return "timed_out";
  if (session.status === "cancelled") return "cancelled";
  return "failed";
}

export async function runUpdaterWorker(options: RunUpdaterOptions): Promise<UpdaterResult> {
  const { config, runId, candidate } = options;
  const sessionId = options.existingSessionId ?? buildTirionSessionId(runId, candidate.name);
  const resumedSession = Boolean(options.existingSessionId);
  const worktree = await ensureWorktree({
    repoPath: config.targetRepoPath,
    stateDir: config.stateDir,
    runId,
    packageName: candidate.name,
    targetVersion: candidate.targetVersion,
    baseBranch: config.githubBaseBranch,
  });

  if (config.dryRun) {
    return {
      packageName: candidate.name,
      targetVersion: candidate.targetVersion,
      sessionId,
      branchName: worktree.branchName,
      worktreePath: worktree.worktreePath,
      status: "skipped",
      exitCode: 0,
      durationMs: 0,
      summary: "Dry run enabled; Tirion was not invoked.",
      stderrPreview: "",
      changedFiles: [],
      resumedSession,
    };
  }

  const subagentStorePath = join(config.stateDir, "subagent-sessions.json");
  const resultDir = join(config.stateDir, "tirion-results");
  mkdirSync(resultDir, { recursive: true });
  const resultFile = join(resultDir, `${sessionId}.json`);
  const profileFactory =
    options.profileFactory ?? ((ctx: TirionProfileContext) => buildTirionProfile(config, ctx));
  const profile = profileFactory({
    worktreePath: worktree.worktreePath,
    sessionId,
    resultFile,
    candidate,
  });

  // Never inherit parent environment variables (SONAR_TOKEN, GITHUB_TOKEN, API keys) into Tirion.
  const sandbox = new LocalSandbox({
    mode: "local",
    root: worktree.worktreePath,
    inheritEnv: false,
  });
  const store = new FileSubagentSessionStore(subagentStorePath);
  const supervisor = new SubagentSupervisor({ store });
  const trace = new InMemoryTraceSink();
  const startedAt = Date.now();
  const secrets = options.extraSecrets ?? [];

  try {
    const started = await supervisor.start({
      task: buildUpdatePrompt(candidate),
      profile,
      sandbox,
      trace,
      cwd: worktree.worktreePath,
      parent: { agentId: "dependency-night-watch" },
      metadata: {
        runId,
        packageName: candidate.name,
        targetVersion: candidate.targetVersion,
        tirionSessionId: sessionId,
      },
    });
    const completed = await supervisor.wait(started.id);
    const durationMs = Date.now() - startedAt;
    const stdout = completed.result?.stdout ?? "";
    const stderr = completed.result?.stderr ?? "";
    const changedFiles = await getChangedFiles(worktree.worktreePath);

    return {
      packageName: candidate.name,
      targetVersion: candidate.targetVersion,
      sessionId,
      branchName: worktree.branchName,
      worktreePath: worktree.worktreePath,
      status: mapSessionStatus(completed),
      exitCode: completed.result?.exitCode ?? null,
      durationMs,
      summary: redactSecrets(readSummaryFromResultFile(resultFile, stdout), secrets),
      stderrPreview: redactSecrets(stderr.trim().slice(0, 800), secrets),
      changedFiles,
      resumedSession,
    };
  } finally {
    supervisor.dispose();
  }
}
