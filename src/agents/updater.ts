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
import type {
  DriftWatchConfig,
  PackageCandidate,
  PrGateResult,
  SonarIssue,
  UpdaterResult,
} from "../types.js";

export interface TirionProfileContext {
  readonly worktreePath: string;
  readonly sessionId: string;
  readonly resultFile: string;
  readonly candidate: PackageCandidate;
}

export type SubagentProfileFactory = (ctx: TirionProfileContext) => SubagentProfile;

export interface RunUpdaterOptions {
  readonly config: DriftWatchConfig;
  readonly runId: string;
  readonly candidate: PackageCandidate;
  readonly existingSessionId?: string | null;
  readonly extraSecrets?: readonly string[];
  readonly profileFactory?: SubagentProfileFactory;
}

export interface RunGateHealOptions {
  readonly config: DriftWatchConfig;
  readonly runId: string;
  readonly targetLabel: string;
  readonly candidate: PackageCandidate;
  readonly gate: PrGateResult;
  readonly existingSessionId: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly extraSecrets?: readonly string[];
  readonly profileFactory?: SubagentProfileFactory;
}

export interface RunSonarIssueOptions {
  readonly config: DriftWatchConfig;
  readonly runId: string;
  readonly issue: SonarIssue;
  readonly existingSessionId?: string | null;
  readonly extraSecrets?: readonly string[];
  readonly profileFactory?: SubagentProfileFactory;
}

interface TirionTaskInput {
  readonly config: DriftWatchConfig;
  readonly runId: string;
  readonly candidate: PackageCandidate;
  readonly sessionId: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly task: string;
  readonly resumedSession: boolean;
  readonly extraSecrets: readonly string[];
  readonly profileFactory?: SubagentProfileFactory;
  readonly metadataExtra?: Record<string, string | number | boolean>;
}

export function buildTirionSessionId(runId: string, packageName: string): string {
  const safe = sanitizeSlug(`${runId}-${packageName}`).slice(0, 100);
  // Tirion reserves the `sess_` prefix for its own IDs.
  return `driftwatch-${safe}`.slice(0, 120);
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

function formatFailedSonarConditions(gate: PrGateResult): string[] {
  const failed = gate.sonar.conditions.filter((condition) => condition.status === "ERROR");
  if (failed.length === 0) {
    return [`SonarQube gate status: ${gate.sonar.status} — ${gate.sonar.detail}`];
  }
  return [
    `SonarQube gate status: ${gate.sonar.status} — ${gate.sonar.detail}`,
    ...failed.map(
      (c) =>
        `- ${c.metricKey}: actual=${c.actualValue || "n/a"}, threshold=${c.errorThreshold || "n/a"}`
    ),
  ];
}

export function buildGateHealPrompt(targetLabel: string, gate: PrGateResult): string {
  const sections: string[] = [
    `The verification gate FAILED for "${targetLabel}". Fix the root cause in this worktree without discarding valid progress.`,
  ];

  if (!gate.testsPassed) {
    sections.push(
      "",
      `### Failed Test Suite (exit code ${gate.testExitCode ?? "unknown"})`,
      gate.testOutputPreview || "No test output captured."
    );
  }

  if (gate.sonar.status === "FAIL") {
    sections.push("", "### Failed SonarQube Quality Gate", ...formatFailedSonarConditions(gate));
  }

  sections.push(
    "",
    "### Strict Rules",
    "1. Fix the underlying code or compatibility bug so tests and SonarQube pass.",
    "2. Do NOT delete, disable, or skip tests.",
    "3. Do NOT suppress or disable SonarQube rules (no NOSONAR comments or rule exclusions).",
    "4. Do NOT commit, push, or open a pull request — the outer Omega gate will re-verify.",
    "5. End with a short summary of the root cause, fix applied, and test results."
  );

  return sections.join("\n");
}

export function buildTirionProfile(
  config: DriftWatchConfig,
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
  if (config.tirionAllowNetwork === "*") {
    args.push("--allow-network");
  } else if (config.tirionAllowNetwork.length > 0) {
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

function buildSkippedResult(
  candidate: PackageCandidate,
  sessionId: string,
  branchName: string,
  worktreePath: string,
  resumedSession: boolean
): UpdaterResult {
  return {
    packageName: candidate.name,
    targetVersion: candidate.targetVersion,
    sessionId,
    branchName,
    worktreePath,
    status: "skipped",
    exitCode: 0,
    durationMs: 0,
    summary: "Dry run enabled; Tirion was not invoked.",
    stderrPreview: "",
    changedFiles: [],
    resumedSession,
  };
}

async function runTirionTask(input: TirionTaskInput): Promise<UpdaterResult> {
  const { config, runId, candidate, sessionId, worktreePath, branchName } = input;
  const subagentStorePath = join(config.stateDir, "subagent-sessions.json");
  const resultDir = join(config.stateDir, "tirion-results");
  mkdirSync(resultDir, { recursive: true });
  const resultFile = join(resultDir, `${sessionId}.json`);
  const profileFactory =
    input.profileFactory ?? ((ctx: TirionProfileContext) => buildTirionProfile(config, ctx));
  const profile = profileFactory({
    worktreePath,
    sessionId,
    resultFile,
    candidate,
  });

  // Never inherit parent environment variables (SONAR_TOKEN, GITHUB_TOKEN, API keys) into Tirion.
  const sandbox = new LocalSandbox({
    mode: "local",
    root: worktreePath,
    inheritEnv: false,
  });
  const store = new FileSubagentSessionStore(subagentStorePath);
  const supervisor = new SubagentSupervisor({ store });
  const trace = new InMemoryTraceSink();
  const startedAt = Date.now();

  try {
    const started = await supervisor.start({
      task: input.task,
      profile,
      sandbox,
      trace,
      cwd: worktreePath,
      parent: { agentId: "driftwatch" },
      metadata: {
        runId,
        packageName: candidate.name,
        targetVersion: candidate.targetVersion,
        tirionSessionId: sessionId,
        ...input.metadataExtra,
      },
    });
    const completed = await supervisor.wait(started.id);
    const durationMs = Date.now() - startedAt;
    const stdout = completed.result?.stdout ?? "";
    const stderr = completed.result?.stderr ?? "";
    const changedFiles = await getChangedFiles(worktreePath);

    return {
      packageName: candidate.name,
      targetVersion: candidate.targetVersion,
      sessionId,
      branchName,
      worktreePath,
      status: mapSessionStatus(completed),
      exitCode: completed.result?.exitCode ?? null,
      durationMs,
      summary: redactSecrets(readSummaryFromResultFile(resultFile, stdout), input.extraSecrets),
      stderrPreview: redactSecrets(stderr.trim().slice(0, 800), input.extraSecrets),
      changedFiles,
      resumedSession: input.resumedSession,
    };
  } finally {
    supervisor.dispose();
  }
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
    return buildSkippedResult(
      candidate,
      sessionId,
      worktree.branchName,
      worktree.worktreePath,
      resumedSession
    );
  }

  return runTirionTask({
    config,
    runId,
    candidate,
    sessionId,
    worktreePath: worktree.worktreePath,
    branchName: worktree.branchName,
    task: buildUpdatePrompt(candidate),
    resumedSession,
    extraSecrets: options.extraSecrets ?? [],
    profileFactory: options.profileFactory,
  });
}

export function buildSonarIssuePrompt(issue: SonarIssue): string {
  const location = issue.line !== null ? `${issue.filePath}:${issue.line}` : issue.filePath;
  return [
    `Fix the open SonarQube ${issue.severity} ${issue.type} issue "${issue.rule}" at "${location}".`,
    `Issue key: ${issue.key}`,
    `Message: ${issue.message || "See SonarQube rule details."}`,
    "Rules:",
    "1. Fix the underlying root cause cleanly in the target file (and related callers/tests only if strictly required).",
    "2. Run the repository test suite and keep all tests passing.",
    "3. Do NOT suppress or disable SonarQube rules (no NOSONAR comments or rule exclusions) and do NOT delete or skip tests.",
    "4. Do NOT commit, push, or open a pull request — the outer Omega gate handles verification and PR creation.",
    "5. End with a short summary of files changed and test results.",
  ].join("\n");
}

export function sonarIssueToCandidate(issue: SonarIssue, runId: string): PackageCandidate {
  return {
    name: `sonar-${issue.key}`,
    currentVersion: issue.rule,
    wantedVersion: issue.rule,
    latestVersion: issue.rule,
    targetVersion: issue.key,
    isOutdated: false,
    isVulnerable: issue.type === "VULNERABILITY" || issue.severity === "BLOCKER",
    severity:
      issue.severity === "BLOCKER" || issue.severity === "CRITICAL"
        ? "critical"
        : issue.severity === "MAJOR"
          ? "high"
          : "moderate",
    advisoryTitle: `${issue.rule}: ${issue.message}`.slice(0, 160),
    isDevDependency: false,
    bumpType: "unknown",
    idempotencyKey: `${runId}:sonar:${issue.key}`,
  };
}

export async function runSonarIssueWorker(options: RunSonarIssueOptions): Promise<UpdaterResult> {
  const { config, runId, issue } = options;
  const sessionId = options.existingSessionId ?? buildTirionSessionId(runId, `sonar-${issue.key}`);
  const resumedSession = Boolean(options.existingSessionId);
  const candidate = sonarIssueToCandidate(issue, runId);
  const worktree = await ensureWorktree({
    repoPath: config.targetRepoPath,
    stateDir: config.stateDir,
    runId,
    packageName: "sonar",
    targetVersion: issue.key,
    baseBranch: config.githubBaseBranch,
  });

  if (config.dryRun) {
    return buildSkippedResult(
      candidate,
      sessionId,
      worktree.branchName,
      worktree.worktreePath,
      resumedSession
    );
  }

  return runTirionTask({
    config,
    runId,
    candidate,
    sessionId,
    worktreePath: worktree.worktreePath,
    branchName: worktree.branchName,
    task: buildSonarIssuePrompt(issue),
    resumedSession,
    extraSecrets: options.extraSecrets ?? [],
    profileFactory: options.profileFactory,
    metadataExtra: { phase: "sonar_issue_fix", issueKey: issue.key, rule: issue.rule },
  });
}

export async function runGateHealWorker(options: RunGateHealOptions): Promise<UpdaterResult> {
  const { config, runId, targetLabel, candidate, gate, existingSessionId, worktreePath, branchName } =
    options;

  if (config.dryRun) {
    return buildSkippedResult(candidate, existingSessionId, branchName, worktreePath, true);
  }

  return runTirionTask({
    config,
    runId,
    candidate,
    sessionId: existingSessionId,
    worktreePath,
    branchName,
    task: buildGateHealPrompt(targetLabel, gate),
    resumedSession: true,
    extraSecrets: options.extraSecrets ?? [],
    profileFactory: options.profileFactory,
    metadataExtra: { phase: "gate_heal", targetLabel },
  });
}
