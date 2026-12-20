import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, runAgent } from "@future-agi/omega-sdk";
import { liveOrScripted } from "@future-agi/omega-core/testing";
import { writeJsonAtomic } from "../checkpoint.js";
import { redactSecrets } from "../logger.js";
import type {
  MorningReportData,
  DriftWatchConfig,
  PackageRunRecord,
  RunLedger,
  SonarIssueRunRecord,
} from "../types.js";

function isVerifiedOutcome(status: string): boolean {
  return (
    status === "updated_verified" ||
    status === "updated_pr_opened" ||
    status === "updated_pr_staged"
  );
}

function isFailedOutcome(status: string): boolean {
  return (
    status === "update_failed" ||
    status === "tests_failed" ||
    status === "sonar_failed" ||
    status === "sonar_blocked"
  );
}

function computeReportCounts(ledger: RunLedger): MorningReportData["counts"] {
  const outcomes = Object.values(ledger.packages);
  const sonarOutcomes = Object.values(ledger.sonarIssues ?? {});
  const sonarIssuesFixed = sonarOutcomes.filter((item) => isVerifiedOutcome(item.status)).length;
  return {
    totalOutdated: ledger.scan?.totalOutdated ?? 0,
    totalVulnerable: ledger.scan?.totalVulnerable ?? 0,
    candidatesQueued: ledger.scan?.candidates.length ?? 0,
    updatedAndVerified: outcomes.filter((pkg) => isVerifiedOutcome(pkg.status)).length,
    prsOpened:
      outcomes.filter((pkg) => pkg.status === "updated_pr_opened").length +
      sonarOutcomes.filter((item) => item.status === "updated_pr_opened").length,
    prsStaged:
      outcomes.filter((pkg) => pkg.status === "updated_pr_staged").length +
      sonarOutcomes.filter((item) => item.status === "updated_pr_staged").length,
    failed:
      outcomes.filter((pkg) => isFailedOutcome(pkg.status)).length +
      sonarOutcomes.filter((item) => isFailedOutcome(item.status)).length,
    selfHealed:
      outcomes.filter((pkg) => (pkg.healAttempts ?? 0) > 0 && isVerifiedOutcome(pkg.status)).length +
      sonarOutcomes.filter((item) => (item.healAttempts ?? 0) > 0 && isVerifiedOutcome(item.status)).length,
    sonarIssuesFound: ledger.sonarIssueScan?.length ?? sonarOutcomes.length,
    sonarIssuesFixed,
    skippedByPolicy: ledger.scan?.skippedByPolicy.length ?? 0,
    skippedByMemory: ledger.scan?.skippedByMemory.length ?? 0,
  };
}

function collectIssues(ledger: RunLedger): string[] {
  const issues: string[] = [...ledger.warnings];
  for (const pkg of Object.values(ledger.packages)) {
    if (pkg.error) {
      issues.push(`${pkg.name}@${pkg.targetVersion}: ${pkg.error}`);
    } else if (pkg.gate && !pkg.gate.gatePassed && pkg.gate.blockReason) {
      issues.push(`${pkg.name}@${pkg.targetVersion}: ${pkg.gate.blockReason}`);
    }
  }
  for (const sonarIssue of Object.values(ledger.sonarIssues ?? {})) {
    if (sonarIssue.error) {
      issues.push(`sonar:${sonarIssue.key} (${sonarIssue.rule}): ${sonarIssue.error}`);
    } else if (sonarIssue.gate && !sonarIssue.gate.gatePassed && sonarIssue.gate.blockReason) {
      issues.push(`sonar:${sonarIssue.key} (${sonarIssue.rule}): ${sonarIssue.gate.blockReason}`);
    }
  }
  if (ledger.scan) {
    for (const warning of ledger.scan.warnings) {
      issues.push(warning);
    }
  }
  return issues;
}

function buildDeterministicSummary(data: Omit<MorningReportData, "summaryText" | "modelUsed">): string {
  const lines = [
    `Checked ${data.counts.totalOutdated} outdated and ${data.counts.totalVulnerable} vulnerable package(s).`,
    `Queued ${data.counts.candidatesQueued}, verified ${data.counts.updatedAndVerified}, fixed ${data.counts.sonarIssuesFixed}/${data.counts.sonarIssuesFound} SonarQube issue(s), opened ${data.counts.prsOpened} PR(s), staged ${data.counts.prsStaged} draft PR(s), and recorded ${data.counts.failed} failure(s)/block(s).`,
  ];
  if (data.counts.selfHealed > 0) {
    lines.push(`Self-healed ${data.counts.selfHealed} item(s) at the verification gate.`);
  }
  if (data.resumeCount > 0) {
    lines.push(
      `Recovered from ${data.resumeCount} crash/restart event(s) without repeating finished steps.`
    );
  }
  if (data.issues.length > 0) {
    lines.push(`Honest issues needing review: ${data.issues.length}.`);
  } else {
    lines.push("No errors or blocked gates occurred during this run.");
  }
  return lines.join(" ");
}

function renderMarkdown(
  report: MorningReportData,
  sonarOutcomes: readonly SonarIssueRunRecord[]
): string {
  const lines: string[] = [
    `# DriftWatch — Morning Report`,
    "",
    `- **Run ID:** \`${report.runId}\``,
    `- **Epoch:** \`${report.epochId}\``,
    `- **Status:** **${report.status.toUpperCase()}**`,
    `- **Target:** \`${report.targetRepoPath}\``,
    `- **Started:** ${report.startedAt}`,
    `- **Generated:** ${report.generatedAt}`,
    `- **Duration:** ${(report.durationMs / 1000).toFixed(1)}s`,
    `- **Reporter Model:** \`${report.modelUsed}\``,
    `- **Crashes / Resumes:** ${report.resumeCount}`,
    "",
    `## Summary`,
    "",
    report.summaryText,
    "",
    `| Metric | Count |`,
    `| --- | ---: |`,
    `| Outdated detected | ${report.counts.totalOutdated} |`,
    `| Vulnerable detected | ${report.counts.totalVulnerable} |`,
    `| Queued for update | ${report.counts.candidatesQueued} |`,
    `| Updated & verified | ${report.counts.updatedAndVerified} |`,
    `| PRs opened | ${report.counts.prsOpened} |`,
    `| PR drafts staged | ${report.counts.prsStaged} |`,
    `| Failed / blocked | ${report.counts.failed} |`,
    `| Self-healed at gate | ${report.counts.selfHealed} |`,
    `| SonarQube issues found | ${report.counts.sonarIssuesFound} |`,
    `| SonarQube issues fixed | ${report.counts.sonarIssuesFixed} |`,
    `| Skipped (policy) | ${report.counts.skippedByPolicy} |`,
    `| Skipped (memory cooldown/dedupe) | ${report.counts.skippedByMemory} |`,
    "",
    `## Package Outcomes`,
    "",
  ];

  if (report.outcomes.length === 0) {
    lines.push("No package updates were attempted in this run.");
  } else {
    lines.push("| Package | Target | Status | Tests | SonarQube | PR / Ref |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const pkg of report.outcomes) {
      const testsLabel = pkg.gate ? (pkg.gate.testsPassed ? "PASS" : "FAIL") : "—";
      const sonarLabel = pkg.gate ? pkg.gate.sonar.status : "—";
      const refLabel = pkg.gate?.prRef ? `\`${pkg.gate.prRef}\`` : "—";
      lines.push(
        `| \`${pkg.name}\` | ${pkg.targetVersion} | ${pkg.status} | ${testsLabel} | ${sonarLabel} | ${refLabel} |`
      );
    }
  }

  lines.push("", `## SonarQube Issues`, "");
  if (sonarOutcomes.length === 0) {
    lines.push("No open SonarQube issues were fixed or attempted in this run.");
  } else {
    lines.push("| Key | Rule | Severity | File | Status | Tests | SonarQube | PR / Ref |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const issue of sonarOutcomes) {
      const testsLabel = issue.gate ? (issue.gate.testsPassed ? "PASS" : "FAIL") : "—";
      const sonarLabel = issue.gate ? issue.gate.sonar.status : "—";
      const refLabel = issue.gate?.prRef ? `\`${issue.gate.prRef}\`` : "—";
      const loc = issue.line !== null ? `${issue.filePath}:${issue.line}` : issue.filePath;
      lines.push(
        `| \`${issue.key}\` | \`${issue.rule}\` | ${issue.severity} | \`${loc}\` | ${issue.status} | ${testsLabel} | ${sonarLabel} | ${refLabel} |`
      );
    }
  }

  lines.push("", `## Crashes & Recovery`, "");
  if (report.crashNotes.length === 0) {
    lines.push("No process crashes or restarts occurred during this run.");
  } else {
    for (const note of report.crashNotes) {
      lines.push(
        `- Resumed at ${note.resumedAt} from superstep ${note.previousSuperstep} (${note.previousPhase}). Skipped completed nodes: [${note.completedNodesBeforeResume.join(", ")}]. Already-finished packages kept intact: [${note.packagesAlreadyDone.join(", ") || "none"}].`
      );
    }
  }

  lines.push("", `## What Went Wrong / Needs Attention`, "");
  if (report.issues.length === 0) {
    lines.push("Nothing went wrong. Review any staged PR drafts below before merging.");
  } else {
    for (const issue of report.issues) {
      lines.push(`- ${issue}`);
    }
  }

  lines.push("", `## PRs Ready for Approval`, "");
  if (report.prsReady.length === 0) {
    lines.push("No PRs are ready for approval from this run.");
  } else {
    for (const pr of report.prsReady) {
      lines.push(
        `- **${pr.packageName}@${pr.targetVersion}** (${pr.mode}, SonarQube: ${pr.sonarStatus}) — branch \`${pr.branchName ?? "n/a"}\` — \`${pr.ref}\``
      );
    }
  }

  if (report.memoryHighlights.length > 0) {
    lines.push("", `## Memory Highlights (Cross-Night)`, "");
    for (const item of report.memoryHighlights) {
      lines.push(`- ${item}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function buildPrsReady(
  outcomes: readonly PackageRunRecord[],
  sonarOutcomes: readonly SonarIssueRunRecord[]
): MorningReportData["prsReady"] {
  const ready: MorningReportData["prsReady"][number][] = [];
  for (const pkg of outcomes) {
    if (pkg.gate && (pkg.gate.prAction === "opened" || pkg.gate.prAction === "staged") && pkg.gate.prRef) {
      ready.push({
        packageName: pkg.name,
        targetVersion: pkg.targetVersion,
        mode: pkg.gate.prAction,
        ref: pkg.gate.prRef,
        branchName: pkg.branchName,
        sonarStatus: pkg.gate.sonar.status,
      });
    }
  }
  for (const issue of sonarOutcomes) {
    if (issue.gate && (issue.gate.prAction === "opened" || issue.gate.prAction === "staged") && issue.gate.prRef) {
      ready.push({
        packageName: `sonar:${issue.key}`,
        targetVersion: issue.rule,
        mode: issue.gate.prAction,
        ref: issue.gate.prRef,
        branchName: issue.branchName,
        sonarStatus: issue.gate.sonar.status,
      });
    }
  }
  return ready;
}

export interface GenerateReportOptions {
  readonly config: DriftWatchConfig;
  readonly ledger: RunLedger;
  readonly memoryHighlights: readonly string[];
  readonly runDir: string;
  readonly fetchImpl?: typeof fetch;
}

export async function generateMorningReport(
  options: GenerateReportOptions
): Promise<{ readonly report: MorningReportData; readonly markdownPath: string; readonly jsonPath: string }> {
  const outcomes = Object.values(options.ledger.packages);
  const sonarOutcomes = Object.values(options.ledger.sonarIssues ?? {});
  const counts = computeReportCounts(options.ledger);
  const issues = collectIssues(options.ledger);
  const startedMs = Date.parse(options.ledger.startedAt);
  const generatedAt = new Date().toISOString();
  const durationMs = Number.isNaN(startedMs) ? 0 : Math.max(0, Date.now() - startedMs);

  const totalSucceeded = counts.updatedAndVerified + counts.sonarIssuesFixed;
  let status: MorningReportData["status"] = "succeeded";
  if (counts.failed > 0 && totalSucceeded > 0) status = "partial";
  else if (counts.failed > 0 && totalSucceeded === 0) status = "failed";

  const baseData: Omit<MorningReportData, "summaryText" | "modelUsed"> = {
    runId: options.ledger.runId,
    epochId: options.ledger.epochId,
    generatedAt,
    startedAt: options.ledger.startedAt,
    targetRepoPath: options.ledger.targetRepoPath,
    durationMs,
    status,
    resumeCount: options.ledger.resumeCount,
    crashNotes: options.ledger.crashNotes,
    counts,
    outcomes,
    prsReady: buildPrsReady(outcomes, sonarOutcomes),
    issues,
    memoryHighlights: options.memoryHighlights,
  };

  const fallbackSummary = buildDeterministicSummary(baseData);
  const model = liveOrScripted({
    scripted: {
      id: "deterministic-morning-reporter",
      turns: [() => ({ content: fallbackSummary })],
    },
    maxCalls: 1,
    env: {
      ...process.env,
      ...(options.config.omegaModel ? { OMEGA_LIVE_MODEL: options.config.omegaModel } : {}),
    },
  });

  const reporterAgent = agent({
    id: "morning-reporter",
    name: "Morning Report Narrator",
    model: model.id,
    instructions:
      "Write a concise, honest 2-4 sentence morning engineering handover summary using only the provided facts. Mention any failures, crashes, resumes, or skipped SonarQube checks plainly.",
  });

  let summaryText = fallbackSummary;
  try {
    const output = await runAgent(
      reporterAgent,
      `Facts JSON:\n${JSON.stringify({ counts, status, resumeCount: baseData.resumeCount, issues, prsReady: baseData.prsReady })}`,
      { providers: [model] }
    );
    if (typeof output.content === "string" && output.content.trim().length > 0) {
      summaryText = output.content.trim();
    }
  } catch {
    summaryText = fallbackSummary;
  }

  const report: MorningReportData = {
    ...baseData,
    modelUsed: model.id,
    summaryText,
  };

  mkdirSync(options.runDir, { recursive: true });
  const markdownPath = join(options.runDir, "morning-report.md");
  const jsonPath = join(options.runDir, "morning-report.json");
  writeFileSync(markdownPath, renderMarkdown(report, sonarOutcomes), "utf8");
  writeJsonAtomic(jsonPath, report);

  if (options.config.morningReportWebhookUrl) {
    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    try {
      await fetchFn(options.config.morningReportWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: `DriftWatch (${report.status.toUpperCase()}) — ${report.summaryText}`,
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      // Webhook failure never invalidates the completed report on disk.
      const detail = error instanceof Error ? error.message : String(error);
      const safeDetail = redactSecrets(detail, [options.config.morningReportWebhookUrl]);
      console.warn(`[reporter] Morning report webhook delivery failed: ${safeDetail}`);
    }
  }

  return { report, markdownPath, jsonPath };
}
