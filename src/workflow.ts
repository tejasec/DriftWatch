import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunnerOptions,
  type ModelProvider,
} from "@future-agi/omega-core";
import { liveOrScripted } from "@future-agi/omega-core/testing";
import {
  clearActiveRun,
  createInitialLedger,
  isTerminalPackageStatus,
  readCheckpoint,
  readRunLedger,
  saveCheckpointAtomic,
  saveRunLedger,
  setActiveRun,
  upsertPackageRecord,
  upsertSonarIssueRecord,
} from "./checkpoint.js";
import { collectSecretValues } from "./config.js";
import { createRunLogger, type RunLogger } from "./logger.js";
import { DriftWatchMemory } from "./memory.js";
import { join } from "node:path";
import { runScannerAgent, type NpmRunner } from "./agents/scanner.js";
import {
  runGateHealWorker,
  runSonarIssueWorker,
  runUpdaterWorker,
  sonarIssueToCandidate,
  type SubagentProfileFactory,
} from "./agents/updater.js";
import {
  runVerificationGate,
  type PrCreator,
  type PrMeta,
  type SonarChecker,
  type TestRunner,
} from "./agents/gate.js";
import { generateMorningReport } from "./agents/reporter.js";
import {
  fetchOpenSonarIssues,
  type SonarIssuesFetchOptions,
  type SonarIssuesFetchResult,
} from "./sonarqube.js";
import type {
  CrashResumeNote,
  DriftWatchConfig,
  PackageCandidate,
  PackageOutcomeStatus,
  PackageRunRecord,
  PrGateResult,
  RunLedger,
  SonarIssue,
  SonarIssueRunRecord,
  UpdaterResult,
} from "./types.js";

export type SonarIssuesFetcher = (options: SonarIssuesFetchOptions) => Promise<SonarIssuesFetchResult>;

export interface WorkflowDependencies {
  readonly npmRunner?: NpmRunner;
  readonly profileFactory?: SubagentProfileFactory;
  readonly testRunner?: TestRunner;
  readonly sonarChecker?: SonarChecker;
  readonly sonarIssuesFetcher?: SonarIssuesFetcher;
  readonly prCreator?: PrCreator;
  readonly webhookFetch?: typeof fetch;
  readonly onPackageHook?: (phase: "before_update" | "after_update", candidate: PackageCandidate, index: number) => void | Promise<void>;
  readonly onEventHook?: AgentWorkflowRunnerOptions["onEvent"];
}

export interface RunWorkflowInput {
  readonly config: DriftWatchConfig;
  readonly runId: string;
  readonly epochId: string;
  readonly resume?: boolean;
  readonly deps?: WorkflowDependencies;
}

export interface RunWorkflowResult {
  readonly runId: string;
  readonly epochId: string;
  readonly status: "succeeded" | "failed" | "partial";
  readonly resumed: boolean;
  readonly reportMarkdownPath: string;
  readonly reportJsonPath: string;
  readonly runDir: string;
  readonly ledger: RunLedger;
}

function createReporterModel(config: DriftWatchConfig): ModelProvider {
  return liveOrScripted({
    scripted: {
      id: "deterministic-handover-note",
      turns: [
        (request) => {
          const userMsg = request.messages.findLast((message) => message.role === "user");
          const raw = typeof userMsg?.content === "string" ? userMsg.content : "";
          return {
            content: raw
              ? `Overnight handover prepared: ${raw.slice(0, 240)}`
              : "Overnight handover prepared from persisted run ledger.",
          };
        },
      ],
    },
    maxCalls: 1,
    env: {
      ...process.env,
      ...(config.omegaModel ? { OMEGA_LIVE_MODEL: config.omegaModel } : {}),
    },
  });
}

function createReporterAgentSpec(model: ModelProvider) {
  return {
    id: "driftwatch-reporter",
    name: "Morning Handover Narrator",
    instructions:
      "Produce one concise, honest sentence summarizing the overnight DriftWatch run from the provided facts.",
    model: model.id,
    tools: [] as string[],
  };
}

function buildWorkflow(model: ModelProvider): AgentWorkflow {
  const reporterSpec = createReporterAgentSpec(model);
  return defineWorkflow({
    id: "driftwatch",
    name: "DriftWatch",
    steps: [
      inputStep("input"),
      toolStep("scan_dependencies", "scan_dependencies", {
        arguments: {
          runId: "{{input.runId}}",
          epochId: "{{input.epochId}}",
        },
        retry: { maxAttempts: 3, backoffMs: 300 },
      }),
      toolStep("apply_updates", "apply_updates", {
        arguments: { runId: "{{input.runId}}" },
      }),
      toolStep("verify_and_gate", "verify_and_gate", {
        arguments: { runId: "{{input.runId}}" },
      }),
      toolStep("scan_sonar_issues", "scan_sonar_issues", {
        arguments: { runId: "{{input.runId}}" },
      }),
      toolStep("fix_sonar_issues", "fix_sonar_issues", {
        arguments: { runId: "{{input.runId}}" },
      }),
      agentStep("morning_handover_note", reporterSpec, {
        input:
          "Run {{input.runId}} epoch {{input.epochId}} scanned {{nodes.scan_dependencies.content.totalOutdated}} outdated and {{nodes.scan_dependencies.content.totalVulnerable}} vulnerable package(s), attempted {{nodes.apply_updates.content.attempted}} update(s), verified {{nodes.verify_and_gate.content.verified}} package(s), found {{nodes.scan_sonar_issues.content.found}} SonarQube issue(s), and fixed {{nodes.fix_sonar_issues.content.fixed}}.",
      }),
      toolStep("write_morning_report", "write_morning_report", {
        arguments: {
          runId: "{{input.runId}}",
          note: "{{nodes.morning_handover_note.content}}",
        },
      }),
      outputStep("final", { inputFrom: "nodes.write_morning_report.content" }),
    ],
  }).workflow;
}

function mapGateOutcomeStatus(
  testsPassed: boolean,
  prAction: "opened" | "staged" | "blocked" | "dry_run",
  sonarStatus: string
): PackageOutcomeStatus {
  if (!testsPassed) return "tests_failed";
  if (prAction === "opened") return "updated_pr_opened";
  if (prAction === "staged") return "updated_pr_staged";
  if (prAction === "dry_run") return "updated_verified";
  return sonarStatus === "FAIL" ? "sonar_failed" : "sonar_blocked";
}

function shouldAttemptGateHeal(config: DriftWatchConfig, gate: PrGateResult): boolean {
  if (gate.gatePassed || config.dryRun) return false;
  return !gate.testsPassed || gate.sonar.status === "FAIL";
}

function buildSonarPrMeta(issue: SonarIssue, updater: UpdaterResult): PrMeta {
  const location = issue.line !== null ? `${issue.filePath}:${issue.line}` : issue.filePath;
  return {
    title: `fix(sonar): resolve ${issue.rule} in ${issue.filePath}`,
    body: [
      `## DriftWatch SonarQube Auto-Fix`,
      "",
      `- **Issue Key:** \`${issue.key}\``,
      `- **Rule:** \`${issue.rule}\` (${issue.severity} ${issue.type})`,
      `- **Location:** \`${location}\``,
      `- **Message:** ${issue.message || "See SonarQube rule details."}`,
      `- **Tirion Session:** \`${updater.sessionId}\``,
      "",
      `### Tirion Summary`,
      updater.summary || "No summary emitted.",
    ].join("\n"),
    slugName: "sonar",
    slugVersion: issue.key,
  };
}

function buildPendingSonarRecord(issue: SonarIssue, existing?: SonarIssueRunRecord): SonarIssueRunRecord {
  return {
    key: issue.key,
    rule: issue.rule,
    severity: issue.severity,
    type: issue.type,
    filePath: issue.filePath,
    line: issue.line,
    message: issue.message,
    status: "in_progress",
    sessionId: existing?.sessionId ?? null,
    branchName: existing?.branchName ?? null,
    worktreePath: existing?.worktreePath ?? null,
    updater: existing?.updater ?? null,
    gate: existing?.gate ?? null,
    attempts: (existing?.attempts ?? 0) + 1,
    healAttempts: existing?.healAttempts ?? 0,
    updatedAt: new Date().toISOString(),
    error: null,
  };
}

async function runGateWithSelfHeal(params: {
  readonly config: DriftWatchConfig;
  readonly runId: string;
  readonly targetLabel: string;
  readonly logTargetName: string;
  readonly candidate: PackageCandidate;
  readonly initialUpdater: UpdaterResult;
  readonly initialHealAttempts: number;
  readonly prMeta?: PrMeta;
  readonly secrets: readonly string[];
  readonly deps: WorkflowDependencies;
  readonly logger: RunLogger;
  readonly persistHealing: (updater: UpdaterResult, gate: PrGateResult, healAttempts: number) => void;
}): Promise<{
  readonly updater: UpdaterResult;
  readonly gate: PrGateResult;
  readonly healAttempts: number;
}> {
  const { config, runId, targetLabel, logTargetName, candidate, secrets, deps, logger } = params;
  let activeUpdater = params.initialUpdater;
  let healAttempts = params.initialHealAttempts;

  let gateResult = await runVerificationGate({
    config,
    runId,
    candidate,
    updater: activeUpdater,
    prMeta: params.prMeta,
    extraSecrets: secrets,
    testRunner: deps.testRunner,
    sonarChecker: deps.sonarChecker,
    prCreator: deps.prCreator,
  });

  while (
    shouldAttemptGateHeal(config, gateResult) &&
    healAttempts < config.maxGateHealAttempts
  ) {
    healAttempts += 1;
    params.persistHealing(activeUpdater, gateResult, healAttempts);

    const healStart = Date.now();
    logger.log({
      agent: "updater",
      step: "heal_gate_failure",
      status: "started",
      packageName: logTargetName,
      details: {
        attempt: healAttempts,
        sessionId: activeUpdater.sessionId,
        reason: gateResult.blockReason ?? "gate failed",
      },
    });

    let healedUpdater: UpdaterResult;
    try {
      healedUpdater = await runGateHealWorker({
        config,
        runId,
        targetLabel,
        candidate,
        gate: gateResult,
        existingSessionId: activeUpdater.sessionId,
        worktreePath: activeUpdater.worktreePath,
        branchName: activeUpdater.branchName,
        extraSecrets: secrets,
        profileFactory: deps.profileFactory,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.log({
        agent: "updater",
        step: "heal_gate_failure",
        status: "failed",
        packageName: logTargetName,
        durationMs: Date.now() - healStart,
        details: { attempt: healAttempts, message },
      });
      break;
    }

    const healOk = healedUpdater.status === "succeeded";
    logger.log({
      agent: "updater",
      step: "heal_gate_failure",
      status: healOk ? "succeeded" : "failed",
      packageName: logTargetName,
      durationMs: Date.now() - healStart,
      details: {
        attempt: healAttempts,
        sessionId: healedUpdater.sessionId,
        tirionStatus: healedUpdater.status,
        changedFiles: healedUpdater.changedFiles.length,
      },
    });
    if (!healOk) {
      break;
    }

    activeUpdater = healedUpdater;
    gateResult = await runVerificationGate({
      config,
      runId,
      candidate,
      updater: activeUpdater,
      prMeta: params.prMeta,
      extraSecrets: secrets,
      testRunner: deps.testRunner,
      sonarChecker: deps.sonarChecker,
      prCreator: deps.prCreator,
    });
  }

  return { updater: activeUpdater, gate: gateResult, healAttempts };
}

function buildPendingRecord(candidate: PackageCandidate, existing?: PackageRunRecord): PackageRunRecord {
  const now = new Date().toISOString();
  return {
    name: candidate.name,
    currentVersion: candidate.currentVersion,
    targetVersion: candidate.targetVersion,
    idempotencyKey: candidate.idempotencyKey,
    isVulnerable: candidate.isVulnerable,
    severity: candidate.severity,
    status: "in_progress",
    sessionId: existing?.sessionId ?? null,
    branchName: existing?.branchName ?? null,
    worktreePath: existing?.worktreePath ?? null,
    updater: existing?.updater ?? null,
    gate: existing?.gate ?? null,
    attempts: (existing?.attempts ?? 0) + 1,
    healAttempts: existing?.healAttempts ?? 0,
    updatedAt: now,
    error: null,
  };
}

function createWorkflowTools(params: {
  readonly config: DriftWatchConfig;
  readonly runId: string;
  readonly epochId: string;
  readonly logger: RunLogger;
  readonly memory: DriftWatchMemory;
  readonly secrets: readonly string[];
  readonly deps: WorkflowDependencies;
  readonly getLedger: () => RunLedger;
  readonly setLedger: (next: RunLedger) => void;
}) {
  const { config, runId, epochId, logger, memory, secrets, deps, getLedger, setLedger } = params;
  const persist = (next: RunLedger): void => {
    setLedger(next);
    saveRunLedger(config.stateDir, next);
  };

  const scanTool = tool({
    name: "scan_dependencies",
    description: "Scan the target repository for outdated and vulnerable npm dependencies.",
    inputSchema: { runId: "string", epochId: "string" },
    execute: async () => {
      const started = Date.now();
      logger.log({ agent: "scanner", step: "scan_dependencies", status: "started" });
      const summary = await runScannerAgent({
        targetRepoPath: config.targetRepoPath,
        epochId,
        policy: config.updatePolicy,
        maxUpdates: config.maxUpdatesPerRun,
        memory,
        cooldownHours: config.memoryCooldownHours,
        npmRunner: deps.npmRunner,
      });
      persist({ ...getLedger(), scan: summary });
      logger.log({
        agent: "scanner",
        step: "scan_dependencies",
        status: "succeeded",
        durationMs: Date.now() - started,
        details: {
          totalOutdated: summary.totalOutdated,
          totalVulnerable: summary.totalVulnerable,
          queued: summary.candidates.length,
          skippedByMemory: summary.skippedByMemory.length,
          skippedByPolicy: summary.skippedByPolicy.length,
        },
      });
      return {
        totalOutdated: summary.totalOutdated,
        totalVulnerable: summary.totalVulnerable,
        queued: summary.candidates.length,
      };
    },
  });

  const updateTool = tool({
    name: "apply_updates",
    description: "Delegate each pending dependency update to headless Tirion in an isolated git worktree.",
    inputSchema: { runId: "string" },
    execute: async () => {
      const ledger = getLedger();
      const candidates = ledger.scan?.candidates ?? [];
      let attempted = 0;

      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        if (!candidate) continue;
        const existing = getLedger().packages[candidate.name];
        if (existing && (isTerminalPackageStatus(existing.status) || existing.updater?.status === "succeeded")) {
          logger.log({
            agent: "updater",
            step: "update_package",
            status: "skipped",
            packageName: candidate.name,
            details: { reason: `already processed (${existing.status})` },
          });
          continue;
        }

        const inProgress = buildPendingRecord(candidate, existing);
        persist(upsertPackageRecord(getLedger(), inProgress));
        logger.log({
          agent: "updater",
          step: "update_package",
          status: existing?.sessionId ? "resumed" : "started",
          packageName: candidate.name,
          details: { targetVersion: candidate.targetVersion, attempt: inProgress.attempts },
        });

        await deps.onPackageHook?.("before_update", candidate, i);
        attempted += 1;
        const started = Date.now();
        let updaterResult: UpdaterResult;
        try {
          updaterResult = await runUpdaterWorker({
            config,
            runId,
            candidate,
            existingSessionId: existing?.sessionId,
            extraSecrets: secrets,
            profileFactory: deps.profileFactory,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failedRecord: PackageRunRecord = {
            ...inProgress,
            status: "update_failed",
            updatedAt: new Date().toISOString(),
            error: message,
          };
          persist(upsertPackageRecord(getLedger(), failedRecord));
          await memory.recordPackageOutcome({
            packageName: candidate.name,
            targetVersion: candidate.targetVersion,
            status: "update_failed",
            reason: message,
          });
          logger.log({
            agent: "updater",
            step: "update_package",
            status: "failed",
            packageName: candidate.name,
            durationMs: Date.now() - started,
            details: { message },
          });
          continue;
        }

        const isFailure = updaterResult.status === "failed" || updaterResult.status === "timed_out" || updaterResult.status === "cancelled";
        const updatedRecord: PackageRunRecord = {
          ...inProgress,
          status: isFailure ? "update_failed" : "in_progress",
          sessionId: updaterResult.sessionId,
          branchName: updaterResult.branchName,
          worktreePath: updaterResult.worktreePath,
          updater: updaterResult,
          updatedAt: new Date().toISOString(),
          error: isFailure ? `Tirion exited with status ${updaterResult.status}` : null,
        };
        persist(upsertPackageRecord(getLedger(), updatedRecord));
        if (isFailure) {
          await memory.recordPackageOutcome({
            packageName: candidate.name,
            targetVersion: candidate.targetVersion,
            status: "update_failed",
            reason: updatedRecord.error ?? updaterResult.status,
          });
        }
        logger.log({
          agent: "updater",
          step: "update_package",
          status: isFailure ? "failed" : "succeeded",
          packageName: candidate.name,
          durationMs: Date.now() - started,
          details: {
            tirionStatus: updaterResult.status,
            sessionId: updaterResult.sessionId,
            changedFiles: updaterResult.changedFiles.length,
          },
        });
        await deps.onPackageHook?.("after_update", candidate, i);
      }

      return { attempted };
    },
  });

  const gateTool = tool({
    name: "verify_and_gate",
    description: "Run tests and SonarQube quality gate for each updated package before staging or opening a PR.",
    inputSchema: { runId: "string" },
    execute: async () => {
      const candidates = getLedger().scan?.candidates ?? [];
      let verified = 0;

      for (const candidate of candidates) {
        const record = getLedger().packages[candidate.name];
        if (!record) continue;
        if (isTerminalPackageStatus(record.status)) {
          continue;
        }
        if (!record.updater || (record.updater.status !== "succeeded" && record.updater.status !== "skipped")) {
          continue;
        }

        const started = Date.now();
        logger.log({
          agent: "gate",
          step: "verify_and_gate",
          status: "started",
          packageName: candidate.name,
        });
        const gateOutcome = await runGateWithSelfHeal({
          config,
          runId,
          targetLabel: `${candidate.name}@${candidate.targetVersion}`,
          logTargetName: candidate.name,
          candidate,
          initialUpdater: record.updater,
          initialHealAttempts: record.healAttempts ?? 0,
          secrets,
          deps,
          logger,
          persistHealing: (updater, gate, healAttempts) => {
            persist(
              upsertPackageRecord(getLedger(), {
                ...record,
                updater,
                gate,
                healAttempts,
                updatedAt: new Date().toISOString(),
              })
            );
          },
        });
        const { updater: activeUpdater, gate: gateResult, healAttempts } = gateOutcome;

        const status = mapGateOutcomeStatus(
          gateResult.testsPassed,
          gateResult.prAction,
          gateResult.sonar.status
        );
        if (gateResult.gatePassed) verified += 1;

        const completedRecord: PackageRunRecord = {
          ...record,
          status,
          updater: activeUpdater,
          gate: gateResult,
          healAttempts,
          updatedAt: new Date().toISOString(),
          error: gateResult.blockReason,
        };
        persist(upsertPackageRecord(getLedger(), completedRecord));
        await memory.recordPackageOutcome({
          packageName: candidate.name,
          targetVersion: candidate.targetVersion,
          status,
          reason: gateResult.prRef ?? gateResult.blockReason ?? status,
        });
        logger.log({
          agent: "gate",
          step: "verify_and_gate",
          status: gateResult.gatePassed ? "succeeded" : "failed",
          packageName: candidate.name,
          durationMs: Date.now() - started,
          details: {
            outcome: status,
            testsPassed: gateResult.testsPassed,
            sonarStatus: gateResult.sonar.status,
            prAction: gateResult.prAction,
            prRef: gateResult.prRef,
          },
        });
      }

      return { verified };
    },
  });

  const scanSonarIssuesTool = tool({
    name: "scan_sonar_issues",
    description: "Scan SonarQube for open BLOCKER, CRITICAL, and MAJOR issues eligible for auto-fixing.",
    inputSchema: { runId: "string" },
    execute: async () => {
      if (!config.enableSonarIssueFixer || config.maxSonarIssuesPerRun === 0) {
        persist({ ...getLedger(), sonarIssueScan: [] });
        logger.log({
          agent: "scanner",
          step: "scan_sonar_issues",
          status: "skipped",
          details: { reason: "disabled by ENABLE_SONAR_ISSUE_FIXER or MAX_SONAR_ISSUES_PER_RUN=0" },
        });
        return { found: 0, queued: 0 };
      }

      const started = Date.now();
      logger.log({ agent: "scanner", step: "scan_sonar_issues", status: "started" });
      const fetchIssues = deps.sonarIssuesFetcher ?? fetchOpenSonarIssues;
      const fetched = await fetchIssues({
        hostUrl: config.sonarHostUrl,
        projectKey: config.sonarProjectKey,
        token: config.sonarToken,
        branch: config.githubBaseBranch,
        maxIssues: Math.max(config.maxSonarIssuesPerRun * 3, 10),
      });

      const eligible: SonarIssue[] = [];
      for (const issue of fetched.issues) {
        const memDecision = await memory.shouldSkip(
          `sonar:${issue.key}`,
          issue.rule,
          config.memoryCooldownHours
        );
        if (!memDecision.skip) {
          eligible.push(issue);
        }
      }
      const queued = eligible.slice(0, config.maxSonarIssuesPerRun);
      const nextWarnings = fetched.warning
        ? [...getLedger().warnings, fetched.warning]
        : getLedger().warnings;
      persist({ ...getLedger(), sonarIssueScan: queued, warnings: nextWarnings });
      logger.log({
        agent: "scanner",
        step: "scan_sonar_issues",
        status: fetched.warning && fetched.issues.length === 0 ? "skipped" : "succeeded",
        durationMs: Date.now() - started,
        details: {
          found: fetched.issues.length,
          queued: queued.length,
          ...(fetched.warning ? { reason: fetched.warning } : {}),
        },
      });
      return { found: fetched.issues.length, queued: queued.length };
    },
  });

  const fixSonarIssuesTool = tool({
    name: "fix_sonar_issues",
    description: "Fix queued open SonarQube issues via headless Tirion and verify with tests and SonarQube gate.",
    inputSchema: { runId: "string" },
    execute: async () => {
      const issues = getLedger().sonarIssueScan ?? [];
      let fixed = 0;

      for (const issue of issues) {
        const existing = getLedger().sonarIssues?.[issue.key];
        if (existing && isTerminalPackageStatus(existing.status)) {
          logger.log({
            agent: "updater",
            step: "fix_sonar_issue",
            status: "skipped",
            packageName: `sonar:${issue.key}`,
            details: { reason: `already processed (${existing.status})` },
          });
          continue;
        }

        const inProgress = buildPendingSonarRecord(issue, existing);
        persist(upsertSonarIssueRecord(getLedger(), inProgress));
        logger.log({
          agent: "updater",
          step: "fix_sonar_issue",
          status: existing?.sessionId ? "resumed" : "started",
          packageName: `sonar:${issue.key}`,
          details: { rule: issue.rule, filePath: issue.filePath },
        });

        const started = Date.now();
        let updaterResult: UpdaterResult;
        try {
          updaterResult = await runSonarIssueWorker({
            config,
            runId,
            issue,
            existingSessionId: existing?.sessionId,
            extraSecrets: secrets,
            profileFactory: deps.profileFactory,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          persist(
            upsertSonarIssueRecord(getLedger(), {
              ...inProgress,
              status: "update_failed",
              updatedAt: new Date().toISOString(),
              error: message,
            })
          );
          await memory.recordPackageOutcome({
            packageName: `sonar:${issue.key}`,
            targetVersion: issue.rule,
            status: "update_failed",
            reason: message,
          });
          logger.log({
            agent: "updater",
            step: "fix_sonar_issue",
            status: "failed",
            packageName: `sonar:${issue.key}`,
            durationMs: Date.now() - started,
            details: { message },
          });
          continue;
        }

        const isFailure =
          updaterResult.status === "failed" ||
          updaterResult.status === "timed_out" ||
          updaterResult.status === "cancelled";
        if (isFailure) {
          const errorText = `Tirion exited with status ${updaterResult.status}`;
          persist(
            upsertSonarIssueRecord(getLedger(), {
              ...inProgress,
              status: "update_failed",
              sessionId: updaterResult.sessionId,
              branchName: updaterResult.branchName,
              worktreePath: updaterResult.worktreePath,
              updater: updaterResult,
              updatedAt: new Date().toISOString(),
              error: errorText,
            })
          );
          await memory.recordPackageOutcome({
            packageName: `sonar:${issue.key}`,
            targetVersion: issue.rule,
            status: "update_failed",
            reason: errorText,
          });
          logger.log({
            agent: "updater",
            step: "fix_sonar_issue",
            status: "failed",
            packageName: `sonar:${issue.key}`,
            durationMs: Date.now() - started,
            details: { tirionStatus: updaterResult.status, sessionId: updaterResult.sessionId },
          });
          continue;
        }

        const syntheticCandidate = sonarIssueToCandidate(issue, runId);
        const gateOutcome = await runGateWithSelfHeal({
          config,
          runId,
          targetLabel: `sonar:${issue.key} (${issue.rule})`,
          logTargetName: `sonar:${issue.key}`,
          candidate: syntheticCandidate,
          initialUpdater: updaterResult,
          initialHealAttempts: inProgress.healAttempts ?? 0,
          prMeta: buildSonarPrMeta(issue, updaterResult),
          secrets,
          deps,
          logger,
          persistHealing: (updater, gate, healAttempts) => {
            persist(
              upsertSonarIssueRecord(getLedger(), {
                ...inProgress,
                sessionId: updater.sessionId,
                branchName: updater.branchName,
                worktreePath: updater.worktreePath,
                updater,
                gate,
                healAttempts,
                updatedAt: new Date().toISOString(),
              })
            );
          },
        });

        const status = mapGateOutcomeStatus(
          gateOutcome.gate.testsPassed,
          gateOutcome.gate.prAction,
          gateOutcome.gate.sonar.status
        );
        if (gateOutcome.gate.gatePassed) fixed += 1;

        persist(
          upsertSonarIssueRecord(getLedger(), {
            ...inProgress,
            status,
            sessionId: gateOutcome.updater.sessionId,
            branchName: gateOutcome.updater.branchName,
            worktreePath: gateOutcome.updater.worktreePath,
            updater: gateOutcome.updater,
            gate: gateOutcome.gate,
            healAttempts: gateOutcome.healAttempts,
            updatedAt: new Date().toISOString(),
            error: gateOutcome.gate.blockReason,
          })
        );
        await memory.recordPackageOutcome({
          packageName: `sonar:${issue.key}`,
          targetVersion: issue.rule,
          status,
          reason: gateOutcome.gate.prRef ?? gateOutcome.gate.blockReason ?? status,
        });
        logger.log({
          agent: "gate",
          step: "fix_sonar_issue",
          status: gateOutcome.gate.gatePassed ? "succeeded" : "failed",
          packageName: `sonar:${issue.key}`,
          durationMs: Date.now() - started,
          details: {
            outcome: status,
            testsPassed: gateOutcome.gate.testsPassed,
            sonarStatus: gateOutcome.gate.sonar.status,
            prAction: gateOutcome.gate.prAction,
            prRef: gateOutcome.gate.prRef,
          },
        });
      }

      return { fixed };
    },
  });

  const reportTool = tool({
    name: "write_morning_report",
    description: "Write the honest Morning Report markdown and JSON artifacts to runs/<runId>/.",
    inputSchema: { runId: "string", note: "string" },
    execute: async () => {
      const started = Date.now();
      logger.log({ agent: "reporter", step: "write_morning_report", status: "started" });
      const highlights = await memory.getHighlights(5);
      const { report, markdownPath, jsonPath } = await generateMorningReport({
        config,
        ledger: getLedger(),
        memoryHighlights: highlights,
        runDir: logger.runDir,
        fetchImpl: deps.webhookFetch,
      });
      const finalStatus = report.status === "failed" ? "failed" : "succeeded";
      persist({
        ...getLedger(),
        status: finalStatus,
        completedAt: new Date().toISOString(),
      });
      clearActiveRun(config.stateDir);
      logger.log({
        agent: "reporter",
        step: "write_morning_report",
        status: "succeeded",
        durationMs: Date.now() - started,
        details: {
          status: report.status,
          markdownPath,
          jsonPath,
          prsStaged: report.counts.prsStaged,
          prsOpened: report.counts.prsOpened,
          failed: report.counts.failed,
        },
      });
      return {
        status: report.status,
        markdownPath,
        jsonPath,
      };
    },
  });

  return [scanTool, updateTool, gateTool, scanSonarIssuesTool, fixSonarIssuesTool, reportTool];
}

export async function runDriftWatchWorkflow(input: RunWorkflowInput): Promise<RunWorkflowResult> {
  const { config, runId, epochId, deps = {} } = input;
  const secrets = collectSecretValues(config);
  const logger = createRunLogger(config.runsDir, runId, epochId, secrets);
  const memory = new DriftWatchMemory(join(config.stateDir, "memory.json"));
  const model = createReporterModel(config);

  const savedCheckpoint = input.resume
    ? readCheckpoint<AgentWorkflowCheckpoint>(config.stateDir, runId)
    : null;
  let ledger = readRunLedger(config.stateDir, runId) ?? createInitialLedger(runId, epochId, config.targetRepoPath);
  const resumed = Boolean(savedCheckpoint);

  if (resumed && savedCheckpoint) {
    const donePackages = Object.values(ledger.packages)
      .filter((pkg) => isTerminalPackageStatus(pkg.status) || pkg.updater?.status === "succeeded")
      .map((pkg) => `${pkg.name}@${pkg.targetVersion}`);
    const note: CrashResumeNote = {
      resumedAt: new Date().toISOString(),
      previousSuperstep: savedCheckpoint.checkpoint.superstep,
      previousPhase: savedCheckpoint.checkpoint.phase,
      completedNodesBeforeResume: [...savedCheckpoint.checkpoint.completedNodeIds],
      nextNodesAfterResume: [...savedCheckpoint.checkpoint.nextNodeIds],
      packagesAlreadyDone: donePackages,
    };
    ledger = {
      ...ledger,
      resumeCount: ledger.resumeCount + 1,
      crashNotes: [...ledger.crashNotes, note],
      status: "in_progress",
    };
    await memory.recordCrashRecovery(
      `Resumed from superstep ${note.previousSuperstep} (${note.previousPhase}); skipped [${note.completedNodesBeforeResume.join(", ")}]`,
      runId
    );
    logger.log({
      agent: "supervisor",
      step: "workflow_resume",
      status: "resumed",
      details: {
        previousSuperstep: note.previousSuperstep,
        completedNodes: note.completedNodesBeforeResume,
        nextNodes: note.nextNodesAfterResume,
        packagesAlreadyDone: donePackages,
      },
    });
  } else {
    logger.log({
      agent: "supervisor",
      step: "workflow_start",
      status: "started",
      details: {
        targetRepoPath: config.targetRepoPath,
        policy: config.updatePolicy,
        prMode: config.prMode,
        dryRun: config.dryRun,
      },
    });
  }

  setActiveRun(config.stateDir, runId, epochId);
  saveRunLedger(config.stateDir, ledger);

  const tools = createWorkflowTools({
    config,
    runId,
    epochId,
    logger,
    memory,
    secrets,
    deps,
    getLedger: () => ledger,
    setLedger: (next) => {
      ledger = next;
    },
  });

  const toolRegistry = new ToolRegistry();
  for (const definition of tools) {
    toolRegistry.register(definition);
  }
  const runtime = new OmegaRuntime({
    tools: toolRegistry,
    providers: new ProviderRegistry().register(model),
  });

  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [createReporterAgentSpec(model)],
    onEvent: async (event) => {
      await deps.onEventHook?.(event);
      if (event.kind === "workflow.checkpointed" && event.checkpoint) {
        saveCheckpointAtomic(config.stateDir, runId, {
          workflowRunId: event.workflowRunId,
          checkpoint: event.checkpoint,
        });
        logger.appendCheckpointRecord({
          phase: event.checkpoint.phase,
          superstep: event.checkpoint.superstep,
          completed: event.checkpoint.completedNodeIds,
          next: event.checkpoint.nextNodeIds,
        });
      }
    },
  });

  const workflow = buildWorkflow(model);
  const workflowOutput =
    resumed && savedCheckpoint
      ? await runner.resume(
          workflow,
          { input: savedCheckpoint.checkpoint.state.input ?? { runId, epochId } },
          { checkpoint: savedCheckpoint.checkpoint }
        )
      : await runner.run(workflow, { input: { runId, epochId } });

  const final = workflowOutput.output as {
    readonly status?: "succeeded" | "failed" | "partial";
    readonly markdownPath?: string;
    readonly jsonPath?: string;
  };

  return {
    runId,
    epochId,
    status: final?.status ?? (ledger.status === "failed" ? "failed" : "succeeded"),
    resumed,
    reportMarkdownPath: final?.markdownPath ?? join(logger.runDir, "morning-report.md"),
    reportJsonPath: final?.jsonPath ?? join(logger.runDir, "morning-report.json"),
    runDir: logger.runDir,
    ledger,
  };
}
