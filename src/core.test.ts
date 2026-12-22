import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadConfig,
  sanitizeSlug,
  ensureWithinDir,
  stripTrailingChar,
  trimChar,
} from "./config.js";
import { resolveExecutable } from "./exec.js";
import { createRunLogger, redactSecrets } from "./logger.js";
import {
  saveCheckpointAtomic,
  readCheckpoint,
  saveRunLedger,
  readRunLedger,
  setActiveRun,
  readActiveRun,
  clearActiveRun,
  createInitialLedger,
  isTerminalPackageStatus,
} from "./checkpoint.js";
import { DriftWatchMemory } from "./memory.js";
import {
  evaluateDueEpoch,
  advanceScheduleAfterSuccess,
  readSchedule,
  writeSchedule,
} from "./scheduler.js";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "driftwatch-core-test-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

describe("config", () => {
  it("loads safe defaults and validates enums", () => {
    const cfg = loadConfig({}, ["/tmp/target"]);
    assert.equal(cfg.prMode, "stage");
    assert.equal(cfg.updatePolicy, "security-and-minor");
    assert.equal(cfg.sonarHostUrl, "https://sonarqube.us");
    assert.equal(cfg.allowSonarSkip, false);
    assert.equal(cfg.maxUpdatesPerRun, 5);
    assert.equal(cfg.runIntervalMs, 3_600_000);
  });

  it("parses CLI overrides and clamps invalid numbers safely", () => {
    const cfg = loadConfig(
      {
        PR_MODE: "github",
        ALLOW_SONAR_SKIP: "true",
        MAX_UPDATES_PER_RUN: "3",
        SONAR_HOST_URL: "https://sonarcloud.io/",
      },
      ["--target", "./fixtures/sample-target", "--dry-run"]
    );
    assert.equal(cfg.prMode, "github");
    assert.equal(cfg.allowSonarSkip, true);
    assert.equal(cfg.maxUpdatesPerRun, 3);
    assert.equal(cfg.sonarHostUrl, "https://sonarcloud.io");
    assert.equal(cfg.dryRun, true);
  });

  it("rejects invalid PR_MODE and path traversal", () => {
    assert.throws(() => loadConfig({ PR_MODE: "force-push" }, []));
    assert.throws(() => ensureWithinDir("/tmp/base", "/etc/passwd"));
    assert.equal(sanitizeSlug("@scope/pkg@1.2.3"), "scope-pkg-1-2-3");
  });

  it("strips trailing and bounding characters in linear time", () => {
    assert.equal(stripTrailingChar("https://sonarcloud.io///", "/"), "https://sonarcloud.io");
    assert.equal(stripTrailingChar("https://sonarcloud.io", "/"), "https://sonarcloud.io");
    assert.equal(stripTrailingChar("///", "/"), "");
    assert.equal(stripTrailingChar("abc", ""), "abc");

    assert.equal(trimChar("---hello-world---", "-"), "hello-world");
    assert.equal(trimChar("///a/b///", "/"), "a/b");
    assert.equal(trimChar("----", "-"), "");
    assert.equal(trimChar("plain", "-"), "plain");
    assert.equal(trimChar("abc", ""), "abc");
  });
});

describe("resolveExecutable", () => {
  it("returns absolute paths unchanged", () => {
    assert.equal(resolveExecutable(process.execPath), process.execPath);
  });

  it("resolves known system binaries from trusted directories", () => {
    const resolvedGit = resolveExecutable("git");
    assert.ok(resolvedGit.startsWith("/"));
    assert.ok(resolvedGit.endsWith("/git"));
  });

  it("throws a clear error when executable is missing", () => {
    assert.throws(
      () => resolveExecutable("driftwatch-definitely-not-installed-binary"),
      /not found in trusted directories/
    );
  });
});

describe("logger and redaction", () => {
  it("redacts token-shaped values before writing logs", () => {
    const raw =
      "Bearer secret_tok_1234567890 ghp_abcdefghijklmnopqrstuvwxyz123456 squ_1234567890abcdef token=mysecretvalue123";
    const cleaned = redactSecrets(raw, ["explicit-secret-xyz"]);
    assert.ok(!cleaned.includes("secret_tok_1234567890"));
    assert.ok(!cleaned.includes("ghp_abcdefghijklmnopqrstuvwxyz123456"));
    assert.ok(!cleaned.includes("squ_1234567890abcdef"));
    assert.ok(!cleaned.includes("mysecretvalue123"));
    assert.ok(cleaned.includes("[REDACTED]"));
  });

  it("writes timestamped events.jsonl and timeline.log entries", async () => {
    await withTempDir((dir) => {
      const logger = createRunLogger(dir, "run-1", "epoch-1", ["top-secret-token"]);
      logger.log({
        agent: "scanner",
        step: "scan_dependencies",
        status: "succeeded",
        durationMs: 42,
        details: { note: "used top-secret-token" },
      });
      const eventsPath = join(dir, "run-1", "events.jsonl");
      const timelinePath = join(dir, "run-1", "timeline.log");
      assert.ok(existsSync(eventsPath));
      assert.ok(existsSync(timelinePath));
      const line = readFileSync(eventsPath, "utf8").trim();
      assert.ok(!line.includes("top-secret-token"));
      const parsed = JSON.parse(line) as { ts: string; step: string; status: string };
      assert.equal(parsed.step, "scan_dependencies");
      assert.equal(parsed.status, "succeeded");
      assert.ok(!Number.isNaN(Date.parse(parsed.ts)));
    });
  });
});

describe("checkpoint and ledger persistence", () => {
  it("writes and reads checkpoints, ledgers, and active run atomically", async () => {
    await withTempDir((dir) => {
      const checkpoint = { phase: "after_superstep", superstep: 2, nextNodeIds: ["apply_updates"] };
      saveCheckpointAtomic(dir, "run-abc", { workflowRunId: "wf-1", checkpoint });
      const loaded = readCheckpoint<{ phase: string; superstep: number }>(dir, "run-abc");
      assert.equal(loaded?.checkpoint.superstep, 2);
      assert.equal(loaded?.workflowRunId, "wf-1");

      const ledger = createInitialLedger("run-abc", "epoch-abc", "/tmp/repo");
      saveRunLedger(dir, ledger);
      assert.equal(readRunLedger(dir, "run-abc")?.epochId, "epoch-abc");

      setActiveRun(dir, "run-abc", "epoch-abc");
      assert.equal(readActiveRun(dir)?.runId, "run-abc");
      clearActiveRun(dir);
      assert.equal(readActiveRun(dir), null);

      assert.equal(isTerminalPackageStatus("updated_pr_staged"), true);
      assert.equal(isTerminalPackageStatus("in_progress"), false);
      assert.equal(isTerminalPackageStatus("pending"), false);
    });
  });
});

describe("DriftWatchMemory", () => {
  it("persists failed-package cooldowns and duplicate-PR guards across reloads", async () => {
    await withTempDir(async (dir) => {
      const memoryFile = join(dir, "memory.json");
      const now = new Date("2026-12-19T02:00:00.000Z");
      const mem1 = new DriftWatchMemory(memoryFile);
      await mem1.recordPackageOutcome({
        packageName: "lodash",
        targetVersion: "4.18.0",
        status: "tests_failed",
        reason: "2 unit tests failed",
        at: now,
      });
      await mem1.recordPackageOutcome({
        packageName: "chalk",
        targetVersion: "5.4.0",
        status: "updated_pr_staged",
        reason: "runs/prs/chalk.json",
        at: now,
      });

      const mem2 = new DriftWatchMemory(memoryFile);
      const failureCheck = await mem2.shouldSkip("lodash", "4.18.0", 24, new Date("2026-12-19T10:00:00.000Z"));
      assert.equal(failureCheck.skip, true);
      assert.match(failureCheck.reason, /cooldown/i);

      const expiredCheck = await mem2.shouldSkip("lodash", "4.18.0", 24, new Date("2026-12-21T10:00:00.000Z"));
      assert.equal(expiredCheck.skip, false);

      const prCheck = await mem2.shouldSkip("chalk", "5.4.0", 24, new Date("2026-12-25T10:00:00.000Z"));
      assert.equal(prCheck.skip, true);
      assert.match(prCheck.reason, /already/i);
    });
  });
});

describe("scheduler", () => {
  it("computes deterministic epochs and only advances lastRunAt on success", async () => {
    await withTempDir((dir) => {
      const schedulePath = join(dir, "schedule.json");
      writeFileSync(
        schedulePath,
        JSON.stringify({
          scheduleId: "driftwatch",
          taskId: "scan",
          cadence: "interval",
          intervalMs: 3_600_000,
          lastRunAt: "2026-12-19T01:00:00.000Z",
        })
      );
      const sched = readSchedule(schedulePath);
      const tooEarly = evaluateDueEpoch(sched, new Date("2026-12-19T01:30:00.000Z"));
      assert.equal(tooEarly.due, false);

      const onTime = evaluateDueEpoch(sched, new Date("2026-12-19T02:05:00.000Z"));
      assert.equal(onTime.due, true);
      assert.equal(onTime.dueAt, "2026-12-19T02:00:00.000Z");

      const updated = advanceScheduleAfterSuccess(schedulePath, onTime.dueAt);
      assert.equal(updated.lastRunAt, "2026-12-19T02:00:00.000Z");

      // Attempting to regress lastRunAt is ignored.
      writeSchedule(schedulePath, updated);
      const unchanged = advanceScheduleAfterSuccess(schedulePath, "2026-12-19T01:00:00.000Z");
      assert.equal(unchanged.lastRunAt, "2026-12-19T02:00:00.000Z");
    });
  });
});
