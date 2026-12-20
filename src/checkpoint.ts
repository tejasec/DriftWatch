import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  PackageOutcomeStatus,
  PackageRunRecord,
  RunLedger,
  SonarIssueRunRecord,
} from "./types.js";

const TERMINAL_STATUSES = new Set<PackageOutcomeStatus>([
  "updated_verified",
  "updated_pr_opened",
  "updated_pr_staged",
  "update_failed",
  "tests_failed",
  "sonar_failed",
  "sonar_blocked",
  "skipped",
]);

export interface SavedCheckpointEnvelope<T = unknown> {
  readonly workflowRunId: string;
  readonly savedAt: string;
  readonly checkpoint: T;
}

export interface ActiveRunPointer {
  readonly runId: string;
  readonly epochId: string;
  readonly updatedAt: string;
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

function readJsonOrNull<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8");
  return JSON.parse(raw) as T;
}

export function checkpointPathFor(stateDir: string, runId: string): string {
  return join(stateDir, "checkpoints", `${runId}.json`);
}

export function ledgerPathFor(stateDir: string, runId: string): string {
  return join(stateDir, "runs", `${runId}.json`);
}

export function activeRunPathFor(stateDir: string): string {
  return join(stateDir, "active-run.json");
}

export function saveCheckpointAtomic<T>(
  stateDir: string,
  runId: string,
  data: { readonly workflowRunId: string; readonly checkpoint: T }
): string {
  const path = checkpointPathFor(stateDir, runId);
  const envelope: SavedCheckpointEnvelope<T> = {
    workflowRunId: data.workflowRunId,
    savedAt: new Date().toISOString(),
    checkpoint: data.checkpoint,
  };
  writeJsonAtomic(path, envelope);
  return path;
}

export function readCheckpoint<T>(stateDir: string, runId: string): SavedCheckpointEnvelope<T> | null {
  return readJsonOrNull<SavedCheckpointEnvelope<T>>(checkpointPathFor(stateDir, runId));
}

export function saveRunLedger(stateDir: string, ledger: RunLedger): string {
  const path = ledgerPathFor(stateDir, ledger.runId);
  const updated: RunLedger = { ...ledger, updatedAt: new Date().toISOString() };
  writeJsonAtomic(path, updated);
  return path;
}

export function readRunLedger(stateDir: string, runId: string): RunLedger | null {
  return readJsonOrNull<RunLedger>(ledgerPathFor(stateDir, runId));
}

export function setActiveRun(stateDir: string, runId: string, epochId: string): void {
  const pointer: ActiveRunPointer = { runId, epochId, updatedAt: new Date().toISOString() };
  writeJsonAtomic(activeRunPathFor(stateDir), pointer);
}

export function readActiveRun(stateDir: string): ActiveRunPointer | null {
  return readJsonOrNull<ActiveRunPointer>(activeRunPathFor(stateDir));
}

export function clearActiveRun(stateDir: string): void {
  const path = activeRunPathFor(stateDir);
  if (existsSync(path)) {
    rmSync(path, { force: true });
  }
}

export function createInitialLedger(runId: string, epochId: string, targetRepoPath: string): RunLedger {
  const now = new Date().toISOString();
  return {
    runId,
    epochId,
    targetRepoPath,
    startedAt: now,
    updatedAt: now,
    completedAt: null,
    status: "in_progress",
    resumeCount: 0,
    crashNotes: [],
    scan: null,
    packages: {},
    warnings: [],
  };
}

export function isTerminalPackageStatus(status: PackageOutcomeStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function upsertPackageRecord(
  ledger: RunLedger,
  record: PackageRunRecord
): RunLedger {
  return {
    ...ledger,
    updatedAt: new Date().toISOString(),
    packages: {
      ...ledger.packages,
      [record.name]: record,
    },
  };
}

export function upsertSonarIssueRecord(
  ledger: RunLedger,
  record: SonarIssueRunRecord
): RunLedger {
  return {
    ...ledger,
    updatedAt: new Date().toISOString(),
    sonarIssues: {
      ...ledger.sonarIssues,
      [record.key]: record,
    },
  };
}
