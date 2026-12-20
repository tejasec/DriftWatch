import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShellSubagentProfile } from "@future-agi/omega-core";
import { loadConfig } from "./config.js";
import { DriftWatchMemory } from "./memory.js";
import { createInitialLedger, upsertPackageRecord } from "./checkpoint.js";
import { classifyBumpType, matchesPolicy, runScannerAgent } from "./agents/scanner.js";
import { runUpdaterWorker, buildTirionSessionId } from "./agents/updater.js";
import { runVerificationGate } from "./agents/gate.js";
import { generateMorningReport } from "./agents/reporter.js";
import type { PackageCandidate } from "./types.js";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "sample", version: "1.0.0", dependencies: { lodash: "4.17.20" } }, null, 2)
  );
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
    { cwd: dir }
  );
}

describe("scanner agent", () => {
  it("classifies semver bumps and filters by policy and memory cooldown", async () => {
    assert.equal(classifyBumpType("1.2.3", "1.2.4"), "patch");
    assert.equal(classifyBumpType("1.2.3", "1.3.0"), "minor");
    assert.equal(classifyBumpType("1.2.3", "2.0.0"), "major");

    const dir = mkdtempSync(join(tmpdir(), "driftwatch-scan-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "app" }));
      const memory = new DriftWatchMemory(join(dir, "memory.json"));
      await memory.recordPackageOutcome({
        packageName: "cooldown-pkg",
        targetVersion: "1.1.0",
        status: "tests_failed",
        reason: "broken test",
      });

      const summary = await runScannerAgent({
        targetRepoPath: dir,
        epochId: "ep-1",
        policy: "security-and-minor",
        maxUpdates: 5,
        memory,
        cooldownHours: 24,
        npmRunner: async (args) => {
          if (args[0] === "outdated") {
            return {
              exitCode: 1,
              stderr: "",
              stdout: JSON.stringify({
                "major-pkg": { current: "1.0.0", wanted: "1.0.1", latest: "2.0.0", type: "dependencies" },
                "cooldown-pkg": { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", type: "dependencies" },
                "good-minor": { current: "1.0.0", wanted: "1.2.0", latest: "1.2.0", type: "dependencies" },
              }),
            };
          }
          return {
            exitCode: 1,
            stderr: "",
            stdout: JSON.stringify({
              vulnerabilities: {
                "major-pkg": {
                  severity: "high",
                  fixAvailable: { name: "major-pkg", version: "2.0.0", isSemVerMajor: true },
                  via: [{ title: "Prototype Pollution" }],
                },
              },
            }),
          };
        },
      });

      assert.equal(summary.candidates.length, 2);
      assert.equal(summary.candidates[0]?.name, "major-pkg");
      assert.equal(summary.candidates[0]?.isVulnerable, true);
      assert.equal(summary.skippedByMemory.length, 1);
      assert.equal(summary.skippedByMemory[0]?.name, "cooldown-pkg");

      const majorNonVuln: PackageCandidate = {
        ...summary.candidates[0]!,
        isVulnerable: false,
        bumpType: "major",
      };
      assert.equal(matchesPolicy(majorNonVuln, "security-and-minor"), false);
      assert.equal(matchesPolicy(majorNonVuln, "all"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("updater worker and verification gate", () => {
  it("runs a CLI updater inside an isolated worktree without leaking parent secrets", async () => {
    const repo = mkdtempSync(join(tmpdir(), "driftwatch-upd-repo-"));
    const stateDir = mkdtempSync(join(tmpdir(), "driftwatch-upd-state-"));
    const runsDir = mkdtempSync(join(tmpdir(), "driftwatch-upd-runs-"));
    const fakeCli = join(stateDir, "fake-tirion.mjs");
    const secretMarker = "SUPER_SECRET_DO_NOT_LEAK_12345";
    process.env.TEST_PARENT_SECRET = secretMarker;

    try {
      initGitRepo(repo);
      writeFileSync(
        fakeCli,
        [
          'import { writeFileSync, readFileSync } from "node:fs";',
          'const prompt = readFileSync(0, "utf8");',
          'const hasSecret = Boolean(process.env.TEST_PARENT_SECRET);',
          'writeFileSync("package.json", JSON.stringify({ name: "sample", version: "1.0.1" }, null, 2));',
          'console.log(JSON.stringify({ leaked: hasSecret, gotPrompt: prompt.includes("lodash") }));',
        ].join("\n")
      );

      const config = loadConfig({
        TARGET_REPO_PATH: repo,
        STATE_DIR: stateDir,
        RUNS_DIR: runsDir,
        PR_MODE: "stage",
        ALLOW_SONAR_SKIP: "false",
      }, []);

      const candidate: PackageCandidate = {
        name: "lodash",
        currentVersion: "4.17.20",
        wantedVersion: "4.17.21",
        latestVersion: "4.17.21",
        targetVersion: "4.17.21",
        isOutdated: true,
        isVulnerable: true,
        severity: "high",
        advisoryTitle: "Command Injection",
        isDevDependency: false,
        bumpType: "patch",
        idempotencyKey: "ep-1:lodash@4.17.21",
      };

      assert.ok(!buildTirionSessionId("r1", "lodash").startsWith("sess_"));

      const updated = await runUpdaterWorker({
        config,
        runId: "r1",
        candidate,
        profileFactory: () =>
          createShellSubagentProfile({
            id: "fake-tirion",
            name: "Fake Tirion",
            command: process.execPath,
            args: [fakeCli],
            timeoutMs: 10_000,
          }),
      });
      assert.equal(updated.status, "succeeded");
      assert.match(updated.summary, /"leaked":false/);
      assert.match(updated.summary, /"gotPrompt":true/);
      assert.deepEqual(updated.changedFiles, ["package.json"]);

      // Fail-closed when SonarQube is skipped and ALLOW_SONAR_SKIP=false
      const blocked = await runVerificationGate({
        config,
        runId: "r1",
        candidate,
        updater: updated,
        testRunner: async () => ({ exitCode: 0, output: "all green", durationMs: 10 }),
        sonarChecker: async () => ({
          status: "SKIPPED",
          projectKey: "",
          hostUrl: "https://sonarqube.us",
          conditions: [],
          detail: "missing SONAR_TOKEN",
          checkedAt: new Date().toISOString(),
        }),
      });
      assert.equal(blocked.gatePassed, false);
      assert.equal(blocked.prAction, "blocked");

      // Stages PR draft when tests PASS and SonarQube returns PASS
      const staged = await runVerificationGate({
        config,
        runId: "r1",
        candidate,
        updater: updated,
        testRunner: async () => ({ exitCode: 0, output: "all green", durationMs: 10 }),
        sonarChecker: async () => ({
          status: "PASS",
          projectKey: "sample",
          hostUrl: "https://sonarqube.us",
          conditions: [],
          detail: "OK",
          checkedAt: new Date().toISOString(),
        }),
      });
      assert.equal(staged.gatePassed, true);
      assert.equal(staged.prAction, "staged");
      assert.ok(staged.prRef && existsSync(staged.prRef));

      // Morning Report writes honest markdown + JSON
      let ledger = createInitialLedger("r1", "ep-1", repo);
      ledger = upsertPackageRecord(ledger, {
        name: candidate.name,
        currentVersion: candidate.currentVersion,
        targetVersion: candidate.targetVersion,
        idempotencyKey: candidate.idempotencyKey,
        isVulnerable: true,
        severity: "high",
        status: "updated_pr_staged",
        sessionId: updated.sessionId,
        branchName: updated.branchName,
        worktreePath: updated.worktreePath,
        updater: updated,
        gate: staged,
        attempts: 1,
        updatedAt: new Date().toISOString(),
        error: null,
      });
      const { report, markdownPath, jsonPath } = await generateMorningReport({
        config,
        ledger,
        memoryHighlights: ["lodash@4.17.21 => updated_pr_staged"],
        runDir: join(runsDir, "r1"),
      });
      assert.equal(report.counts.prsStaged, 1);
      assert.ok(existsSync(markdownPath));
      assert.ok(existsSync(jsonPath));
      assert.match(readFileSync(markdownPath, "utf8"), /lodash@4\.17\.21/);
    } finally {
      delete process.env.TEST_PARENT_SECRET;
      rmSync(repo, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(runsDir, { recursive: true, force: true });
    }
  });
});
