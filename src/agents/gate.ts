import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { writeJsonAtomic } from "../checkpoint.js";
import { sanitizeSlug } from "../config.js";
import { resolveExecutable } from "../exec.js";
import { commitWorktreeChanges } from "../git-worktree.js";
import { redactSecrets } from "../logger.js";
import { checkSonarQualityGate, type SonarCheckOptions } from "../sonarqube.js";
import type {
  DriftWatchConfig,
  PackageCandidate,
  PrGateResult,
  SonarGateResult,
  UpdaterResult,
} from "../types.js";

const execFileAsync = promisify(execFile);

export interface ExecCommandResult {
  readonly exitCode: number;
  readonly output: string;
  readonly durationMs: number;
}

export type TestRunner = (command: string, cwd: string) => Promise<ExecCommandResult>;
export type SonarChecker = (options: SonarCheckOptions) => Promise<SonarGateResult>;
export type PrCreator = (input: {
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
}) => Promise<string>;

function splitCommand(command: string): { readonly bin: string; readonly args: string[] } {
  const parts = command
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  const bin = parts[0];
  if (!bin) {
    throw new Error("TARGET_TEST_CMD cannot be empty.");
  }
  return { bin, args: parts.slice(1) };
}

async function defaultTestRunner(command: string, cwd: string): Promise<ExecCommandResult> {
  const { bin, args } = splitCommand(command);
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(resolveExecutable(bin), args, {
      cwd,
      encoding: "utf8",
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return {
      exitCode: 0,
      output: `${stdout}\n${stderr}`.trim(),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      output: `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err.message ?? ""}`.trim(),
      durationMs: Date.now() - started,
    };
  }
}

async function defaultGithubPrCreator(input: {
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
}): Promise<string> {
  await execFileAsync(resolveExecutable("git"), ["push", "-u", "origin", input.branchName], {
    cwd: input.worktreePath,
    encoding: "utf8",
    timeout: 60_000,
  });
  const { stdout } = await execFileAsync(
    resolveExecutable("gh"),
    [
      "pr",
      "create",
      "--base",
      input.baseBranch,
      "--head",
      input.branchName,
      "--title",
      input.title,
      "--body",
      input.body,
    ],
    {
      cwd: input.worktreePath,
      encoding: "utf8",
      timeout: 60_000,
    }
  );
  return stdout.trim();
}

function buildPrBody(
  candidate: PackageCandidate,
  updater: UpdaterResult,
  testExitCode: number | null,
  sonar: SonarGateResult
): string {
  return [
    `## DriftWatch Update`,
    "",
    `- **Package:** \`${candidate.name}\` (${candidate.currentVersion} -> ${candidate.targetVersion})`,
    `- **Reason:** ${candidate.isVulnerable ? `Security advisory (${candidate.severity ?? "unknown"}): ${candidate.advisoryTitle ?? "vulnerable"}` : `Outdated (${candidate.bumpType} bump)`}`,
    `- **Tirion Session:** \`${updater.sessionId}\``,
    `- **Tests:** ${testExitCode === 0 ? "PASS" : `FAIL (exit ${testExitCode})`}`,
    `- **SonarQube Quality Gate:** ${sonar.status} — ${sonar.detail}`,
    "",
    `### Tirion Summary`,
    updater.summary || "No summary emitted.",
  ].join("\n");
}

function evaluateSonarGatePolicy(
  sonar: SonarGateResult,
  allowSonarSkip: boolean
): { readonly ok: boolean; readonly reason: string | null } {
  if (sonar.status === "PASS") return { ok: true, reason: null };
  if (sonar.status === "SKIPPED" && allowSonarSkip) return { ok: true, reason: null };
  if (sonar.status === "SKIPPED") {
    return {
      ok: false,
      reason: `${sonar.detail} Set ALLOW_SONAR_SKIP=true only for offline local demos.`,
    };
  }
  return { ok: false, reason: `SonarQube quality gate ${sonar.status}: ${sonar.detail}` };
}

export interface PrMeta {
  readonly title: string;
  readonly body: string;
  readonly slugName: string;
  readonly slugVersion: string;
}

export interface RunGateOptions {
  readonly config: DriftWatchConfig;
  readonly runId: string;
  readonly candidate: PackageCandidate;
  readonly updater: UpdaterResult;
  readonly prMeta?: PrMeta;
  readonly extraSecrets?: readonly string[];
  readonly testRunner?: TestRunner;
  readonly sonarChecker?: SonarChecker;
  readonly prCreator?: PrCreator;
}

export async function runVerificationGate(options: RunGateOptions): Promise<PrGateResult> {
  const { config, runId, candidate, updater } = options;
  const secrets = options.extraSecrets ?? [];
  const runTests = options.testRunner ?? defaultTestRunner;
  const runSonar = options.sonarChecker ?? checkSonarQualityGate;

  const testResult = await runTests(config.targetTestCmd, updater.worktreePath);
  const testsPassed = testResult.exitCode === 0;
  const testOutputPreview = redactSecrets(testResult.output.slice(-1000), secrets);

  const sonar = await runSonar({
    hostUrl: config.sonarHostUrl,
    projectKey: config.sonarProjectKey,
    token: config.sonarToken,
    branch: config.githubBaseBranch,
    waitMs: config.targetSonarWaitMs,
  });

  if (!testsPassed) {
    return {
      packageName: candidate.name,
      targetVersion: candidate.targetVersion,
      testsPassed: false,
      testExitCode: testResult.exitCode,
      testDurationMs: testResult.durationMs,
      testOutputPreview,
      sonar,
      gatePassed: false,
      prAction: "blocked",
      prRef: null,
      blockReason: `Test suite exited with code ${testResult.exitCode}.`,
    };
  }

  const sonarPolicy = evaluateSonarGatePolicy(sonar, config.allowSonarSkip);
  if (!sonarPolicy.ok) {
    return {
      packageName: candidate.name,
      targetVersion: candidate.targetVersion,
      testsPassed: true,
      testExitCode: testResult.exitCode,
      testDurationMs: testResult.durationMs,
      testOutputPreview,
      sonar,
      gatePassed: false,
      prAction: "blocked",
      prRef: null,
      blockReason: sonarPolicy.reason,
    };
  }

  if (config.dryRun) {
    return {
      packageName: candidate.name,
      targetVersion: candidate.targetVersion,
      testsPassed: true,
      testExitCode: testResult.exitCode,
      testDurationMs: testResult.durationMs,
      testOutputPreview,
      sonar,
      gatePassed: true,
      prAction: "dry_run",
      prRef: null,
      blockReason: null,
    };
  }

  const title =
    options.prMeta?.title ?? `chore(deps): bump ${candidate.name} to ${candidate.targetVersion}`;
  const body =
    options.prMeta?.body ?? buildPrBody(candidate, updater, testResult.exitCode, sonar);
  const slugName = options.prMeta?.slugName ?? candidate.name;
  const slugVersion = options.prMeta?.slugVersion ?? candidate.targetVersion;
  const commitResult = await commitWorktreeChanges(updater.worktreePath, title);

  if (config.prMode === "github") {
    const createPr = options.prCreator ?? defaultGithubPrCreator;
    const prUrl = await createPr({
      worktreePath: updater.worktreePath,
      branchName: updater.branchName,
      baseBranch: config.githubBaseBranch,
      title,
      body,
    });
    return {
      packageName: candidate.name,
      targetVersion: candidate.targetVersion,
      testsPassed: true,
      testExitCode: testResult.exitCode,
      testDurationMs: testResult.durationMs,
      testOutputPreview,
      sonar,
      gatePassed: true,
      prAction: "opened",
      prRef: prUrl,
      blockReason: null,
    };
  }

  const prDraftPath = join(
    config.runsDir,
    "prs",
    `${runId}-${sanitizeSlug(slugName)}-${sanitizeSlug(slugVersion)}.json`
  );
  writeJsonAtomic(prDraftPath, {
    runId,
    stagedAt: new Date().toISOString(),
    packageName: candidate.name,
    currentVersion: candidate.currentVersion,
    targetVersion: candidate.targetVersion,
    branchName: updater.branchName,
    baseBranch: config.githubBaseBranch,
    commitSha: commitResult.commitSha,
    title,
    body,
    sonarStatus: sonar.status,
    testsPassed: true,
    tirionSessionId: updater.sessionId,
  });

  return {
    packageName: candidate.name,
    targetVersion: candidate.targetVersion,
    testsPassed: true,
    testExitCode: testResult.exitCode,
    testDurationMs: testResult.durationMs,
    testOutputPreview,
    sonar,
    gatePassed: true,
    prAction: "staged",
    prRef: prDraftPath,
    blockReason: null,
  };
}
