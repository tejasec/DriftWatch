export type UpdatePolicy =
  | "security-only"
  | "patch"
  | "minor"
  | "security-and-minor"
  | "all";

export type PrMode = "stage" | "github";

export type RunMode = "once" | "schedule";

export type StepStatus =
  | "started"
  | "succeeded"
  | "failed"
  | "skipped"
  | "resumed"
  | "crashed";

export type SonarStatus = "PASS" | "FAIL" | "SKIPPED" | "ERROR";

export type PackageOutcomeStatus =
  | "pending"
  | "in_progress"
  | "updated_verified"
  | "updated_pr_opened"
  | "updated_pr_staged"
  | "update_failed"
  | "tests_failed"
  | "sonar_failed"
  | "sonar_blocked"
  | "skipped";

export type SeverityLevel = "info" | "low" | "moderate" | "high" | "critical";

export interface DriftWatchConfig {
  readonly targetRepoPath: string;
  readonly prMode: PrMode;
  readonly githubBaseBranch: string;
  readonly updatePolicy: UpdatePolicy;
  readonly maxUpdatesPerRun: number;
  readonly memoryCooldownHours: number;
  readonly runIntervalMs: number;
  readonly tirionBin: string;
  readonly tirionAccess: string;
  readonly tirionPermissionMode: string;
  readonly tirionAllowNetwork: string;
  readonly tirionTimeoutSec: number;
  readonly tirionModel: string;
  readonly targetTestCmd: string;
  readonly sonarHostUrl: string;
  readonly sonarProjectKey: string;
  readonly sonarToken: string;
  readonly targetSonarWaitMs: number;
  readonly allowSonarSkip: boolean;
  readonly maxGateHealAttempts: number;
  readonly enableSonarIssueFixer: boolean;
  readonly maxSonarIssuesPerRun: number;
  readonly omegaModel: string;
  readonly morningReportWebhookUrl: string;
  readonly runsDir: string;
  readonly stateDir: string;
  readonly scheduleFile: string;
  readonly dryRun: boolean;
  readonly simulateCrashAfterUpdates?: number;
}

export interface PackageCandidate {
  readonly name: string;
  readonly currentVersion: string;
  readonly wantedVersion: string;
  readonly latestVersion: string;
  readonly targetVersion: string;
  readonly isOutdated: boolean;
  readonly isVulnerable: boolean;
  readonly severity: SeverityLevel | null;
  readonly advisoryTitle: string | null;
  readonly isDevDependency: boolean;
  readonly bumpType: "patch" | "minor" | "major" | "unknown";
  readonly idempotencyKey: string;
}

export interface ScanSummary {
  readonly scannedAt: string;
  readonly targetRepoPath: string;
  readonly totalOutdated: number;
  readonly totalVulnerable: number;
  readonly candidates: readonly PackageCandidate[];
  readonly skippedByPolicy: readonly SkippedPackage[];
  readonly skippedByMemory: readonly SkippedPackage[];
  readonly warnings: readonly string[];
}

export interface SkippedPackage {
  readonly name: string;
  readonly targetVersion: string;
  readonly reason: string;
}

export interface UpdaterResult {
  readonly packageName: string;
  readonly targetVersion: string;
  readonly sessionId: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly status: "succeeded" | "failed" | "timed_out" | "cancelled" | "skipped";
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly summary: string;
  readonly stderrPreview: string;
  readonly changedFiles: readonly string[];
  readonly resumedSession: boolean;
}

export interface SonarGateResult {
  readonly status: SonarStatus;
  readonly projectKey: string;
  readonly hostUrl: string;
  readonly conditions: readonly SonarCondition[];
  readonly detail: string;
  readonly checkedAt: string;
}

export interface SonarCondition {
  readonly metricKey: string;
  readonly status: string;
  readonly actualValue: string;
  readonly errorThreshold: string;
}

export interface PrGateResult {
  readonly packageName: string;
  readonly targetVersion: string;
  readonly testsPassed: boolean;
  readonly testExitCode: number | null;
  readonly testDurationMs: number;
  readonly testOutputPreview: string;
  readonly sonar: SonarGateResult;
  readonly gatePassed: boolean;
  readonly prAction: "opened" | "staged" | "blocked" | "dry_run";
  readonly prRef: string | null;
  readonly blockReason: string | null;
}

export interface PackageRunRecord {
  readonly name: string;
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly idempotencyKey: string;
  readonly isVulnerable: boolean;
  readonly severity: SeverityLevel | null;
  readonly status: PackageOutcomeStatus;
  readonly sessionId: string | null;
  readonly branchName: string | null;
  readonly worktreePath: string | null;
  readonly updater: UpdaterResult | null;
  readonly gate: PrGateResult | null;
  readonly attempts: number;
  readonly healAttempts?: number;
  readonly updatedAt: string;
  readonly error: string | null;
}

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly message: string;
  readonly component: string;
  readonly filePath: string;
  readonly line: number | null;
}

export interface SonarIssueRunRecord {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly filePath: string;
  readonly line: number | null;
  readonly message: string;
  readonly status: PackageOutcomeStatus;
  readonly sessionId: string | null;
  readonly branchName: string | null;
  readonly worktreePath: string | null;
  readonly updater: UpdaterResult | null;
  readonly gate: PrGateResult | null;
  readonly attempts: number;
  readonly healAttempts?: number;
  readonly updatedAt: string;
  readonly error: string | null;
}

export interface CrashResumeNote {
  readonly resumedAt: string;
  readonly previousSuperstep: number;
  readonly previousPhase: string;
  readonly completedNodesBeforeResume: readonly string[];
  readonly nextNodesAfterResume: readonly string[];
  readonly packagesAlreadyDone: readonly string[];
}

export interface RunLedger {
  readonly runId: string;
  readonly epochId: string;
  readonly targetRepoPath: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly status: "in_progress" | "succeeded" | "failed";
  readonly resumeCount: number;
  readonly crashNotes: readonly CrashResumeNote[];
  readonly scan: ScanSummary | null;
  readonly packages: Record<string, PackageRunRecord>;
  readonly sonarIssueScan?: readonly SonarIssue[];
  readonly sonarIssues?: Record<string, SonarIssueRunRecord>;
  readonly warnings: readonly string[];
}

export interface RunLogEvent {
  readonly ts: string;
  readonly runId: string;
  readonly epochId: string;
  readonly agent: string;
  readonly step: string;
  readonly status: StepStatus;
  readonly packageName?: string;
  readonly durationMs?: number;
  readonly details?: Record<string, unknown>;
}

export interface ScheduleConfig {
  readonly scheduleId: string;
  readonly taskId: string;
  readonly cadence: "interval" | "hourly" | "daily" | "manual";
  readonly intervalMs: number;
  readonly lastRunAt: string;
}

export interface DueEpochDecision {
  readonly due: boolean;
  readonly epochId: string;
  readonly dueAt: string;
  readonly reason: string;
}

export interface MorningReportData {
  readonly runId: string;
  readonly epochId: string;
  readonly generatedAt: string;
  readonly startedAt: string;
  readonly targetRepoPath: string;
  readonly durationMs: number;
  readonly status: "succeeded" | "failed" | "partial";
  readonly modelUsed: string;
  readonly resumeCount: number;
  readonly crashNotes: readonly CrashResumeNote[];
  readonly counts: {
    readonly totalOutdated: number;
    readonly totalVulnerable: number;
    readonly candidatesQueued: number;
    readonly updatedAndVerified: number;
    readonly prsOpened: number;
    readonly prsStaged: number;
    readonly failed: number;
    readonly selfHealed: number;
    readonly sonarIssuesFound: number;
    readonly sonarIssuesFixed: number;
    readonly skippedByPolicy: number;
    readonly skippedByMemory: number;
  };
  readonly outcomes: readonly PackageRunRecord[];
  readonly prsReady: readonly {
    readonly packageName: string;
    readonly targetVersion: string;
    readonly mode: "opened" | "staged";
    readonly ref: string;
    readonly branchName: string | null;
    readonly sonarStatus: SonarStatus;
  }[];
  readonly issues: readonly string[];
  readonly memoryHighlights: readonly string[];
  readonly summaryText: string;
}
