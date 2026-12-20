import "dotenv/config";
import { readActiveRun } from "./checkpoint.js";
import { loadConfig } from "./config.js";
import { isGitRepository } from "./git-worktree.js";
import {
  advanceScheduleAfterSuccess,
  buildRunId,
  evaluateDueEpoch,
  readSchedule,
} from "./scheduler.js";
import { runDriftWatchWorkflow } from "./workflow.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

async function runSingleTick(argv: readonly string[], force: boolean): Promise<boolean> {
  const config = loadConfig(process.env, argv);
  const active = readActiveRun(config.stateDir);
  if (active) {
    console.log(`[driftwatch] Resuming interrupted run ${active.runId} (epoch ${active.epochId})...`);
    const result = await runDriftWatchWorkflow({
      config,
      runId: active.runId,
      epochId: active.epochId,
      resume: true,
    });
    console.log(`[driftwatch] Resumed run finished (${result.status}). Report: ${result.reportMarkdownPath}`);
    return result.status !== "failed";
  }

  if (!config.dryRun && !(await isGitRepository(config.targetRepoPath))) {
    console.error(
      `[driftwatch] Target "${config.targetRepoPath}" is not a git repository. ` +
        `Initialize git or pass --target <path-to-git-repo> (or use --dry-run after setting up a repo).`
    );
    return false;
  }

  const schedule = readSchedule(config.scheduleFile);
  const decision = evaluateDueEpoch(schedule, new Date(), force);
  if (!decision.due) {
    console.log(`[driftwatch] Not due yet (${decision.reason}); next run at ${decision.dueAt}.`);
    return true;
  }

  const runId = buildRunId(decision.epochId);
  console.log(`[driftwatch] Starting run ${runId} (epoch ${decision.epochId}) on ${config.targetRepoPath}...`);
  const result = await runDriftWatchWorkflow({
    config,
    runId,
    epochId: decision.epochId,
    resume: false,
  });

  if (result.status !== "failed") {
    advanceScheduleAfterSuccess(config.scheduleFile, decision.dueAt);
  }
  console.log(`[driftwatch] Run finished (${result.status}). Morning report: ${result.reportMarkdownPath}`);
  return result.status !== "failed";
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const scheduleMode = argv.includes("--schedule");
  const resumeOnly = argv.includes("--resume");
  const forceOnce = argv.includes("--once") || !scheduleMode;

  if (resumeOnly) {
    const config = loadConfig(process.env, argv);
    const active = readActiveRun(config.stateDir);
    if (!active) {
      console.log("[driftwatch] No interrupted run found in state/active-run.json.");
      return;
    }
    const result = await runDriftWatchWorkflow({
      config,
      runId: active.runId,
      epochId: active.epochId,
      resume: true,
    });
    console.log(`[driftwatch] Resumed run finished (${result.status}). Report: ${result.reportMarkdownPath}`);
    return;
  }

  if (!scheduleMode) {
    const ok = await runSingleTick(argv, forceOnce);
    if (!ok) process.exitCode = 1;
    return;
  }

  const config = loadConfig(process.env, argv);
  console.log(
    `[driftwatch] Scheduler active (interval=${config.runIntervalMs}ms, target=${config.targetRepoPath}). Press Ctrl+C to stop.`
  );
  let stopping = false;
  process.on("SIGINT", () => {
    stopping = true;
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });

  while (!stopping) {
    await runSingleTick(argv, false);
    const pollMs = Math.min(config.runIntervalMs, 60_000);
    await sleep(pollMs);
  }
  console.log("[driftwatch] Scheduler stopped cleanly.");
}

main().catch((error) => {
  console.error("[driftwatch] Fatal error:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
