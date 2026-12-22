import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./checkpoint.js";
import { trimChar } from "./config.js";
import { resolveExecutable } from "./exec.js";
import type { DueEpochDecision, ScheduleConfig } from "./types.js";

const DEFAULT_SCHEDULE: ScheduleConfig = {
  scheduleId: "driftwatch",
  taskId: "nightly-dependency-scan",
  cadence: "interval",
  intervalMs: 3_600_000,
  lastRunAt: new Date(Date.now() - 3_600_000).toISOString(),
};

function cadenceIntervalMs(schedule: ScheduleConfig): number {
  if (schedule.cadence === "hourly") return 3_600_000;
  if (schedule.cadence === "daily") return 86_400_000;
  return schedule.intervalMs;
}

export function readSchedule(schedulePath: string): ScheduleConfig {
  if (!existsSync(schedulePath)) {
    return DEFAULT_SCHEDULE;
  }
  const parsed = JSON.parse(readFileSync(schedulePath, "utf8")) as Partial<ScheduleConfig>;
  return {
    scheduleId: parsed.scheduleId ?? DEFAULT_SCHEDULE.scheduleId,
    taskId: parsed.taskId ?? DEFAULT_SCHEDULE.taskId,
    cadence: parsed.cadence ?? DEFAULT_SCHEDULE.cadence,
    intervalMs:
      typeof parsed.intervalMs === "number" && parsed.intervalMs > 0
        ? parsed.intervalMs
        : DEFAULT_SCHEDULE.intervalMs,
    lastRunAt: parsed.lastRunAt ?? DEFAULT_SCHEDULE.lastRunAt,
  };
}

export function writeSchedule(schedulePath: string, schedule: ScheduleConfig): void {
  writeJsonAtomic(schedulePath, schedule);
}

export function evaluateDueEpoch(
  schedule: ScheduleConfig,
  now: Date = new Date(),
  force = false
): DueEpochDecision {
  if (schedule.cadence === "manual" && !force) {
    return {
      due: false,
      epochId: `manual-${now.toISOString()}`,
      dueAt: now.toISOString(),
      reason: "manual cadence requires --force or --once",
    };
  }
  const lastMs = Date.parse(schedule.lastRunAt);
  const intervalMs = cadenceIntervalMs(schedule);
  if (Number.isNaN(lastMs)) {
    throw new Error(`Invalid lastRunAt timestamp in schedule: "${schedule.lastRunAt}"`);
  }
  const nextDueMs = lastMs + intervalMs;
  const dueAt = new Date(nextDueMs).toISOString();
  const epochId = `${schedule.scheduleId}-${dueAt.replaceAll(/[:.]/g, "-")}`;
  if (force) {
    return { due: true, epochId, dueAt: now.toISOString(), reason: "forced_run" };
  }
  if (now.getTime() >= nextDueMs) {
    return { due: true, epochId, dueAt, reason: "interval_elapsed" };
  }
  return { due: false, epochId, dueAt, reason: "not_due_yet" };
}

export function advanceScheduleAfterSuccess(
  schedulePath: string,
  completedDueAt: string
): ScheduleConfig {
  const current = readSchedule(schedulePath);
  const currentMs = Date.parse(current.lastRunAt);
  const candidateMs = Date.parse(completedDueAt);
  if (Number.isNaN(candidateMs) || (!Number.isNaN(currentMs) && candidateMs <= currentMs)) {
    return current;
  }
  const updated: ScheduleConfig = { ...current, lastRunAt: completedDueAt };
  writeSchedule(schedulePath, updated);
  return updated;
}

export function buildRunId(epochId: string): string {
  const clean = trimChar(epochId.replaceAll(/[^a-zA-Z0-9_-]+/g, "-"), "-");
  return clean.slice(0, 72) || `run-${Date.now()}`;
}

export function triggerOmegaDurableDueRun(
  cwd: string,
  schedulePath: string,
  agentSpecPath = "omega.agent.json",
  omegaBin: string = process.env.OMEGA_BIN?.trim() || "omega"
): { readonly ok: boolean; readonly output: string } {
  const runStore = join(".omega", "runs.sqlite");
  try {
    const resolvedOmega = resolveExecutable(omegaBin);
    const stdout = execFileSync(
      resolvedOmega,
      [
        "durable-task",
        "due-run",
        "--spec",
        agentSpecPath,
        "--schedule-file",
        schedulePath,
        "--run-store",
        runStore,
        "--input-template",
        "Run DriftWatch for {epochId}.",
        "--json",
      ],
      { cwd, encoding: "utf8", timeout: 30_000 }
    );
    return { ok: true, output: stdout.trim() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, output: message };
  }
}
