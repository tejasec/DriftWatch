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
import { runUpdaterWorker, buildTirionSessionId, buildGateHealPrompt } from "./agents/updater.js";
import { runVerificationGate } from "./agents/gate.js";
import { generateMorningReport } from "./agents/reporter.js";
import { runDriftWatchWorkflow } from "./workflow.js";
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

describe("gate-failure self-healing retry loop", () => {
  it("resumes the exact same Tirion session when tests fail once then pass", async () => {
    const repo = mkdtempSync(join(tmpdir(), "driftwatch-heal-repo-"));
    const stateDir = mkdtempSync(join(tmpdir(), "driftwatch-heal-state-"));
    const runsDir = mkdtempSync(join(tmpdir(), "driftwatch-heal-runs-"));
    const fakeCli = join(stateDir, "fake-heal-tirion.mjs");
    const seenSessions: string[] = [];
    let testCalls = 0;

    try {
      initGitRepo(repo);
      writeFileSync(
        fakeCli,
        [
          'import { readFileSync, writeFileSync } from "node:fs";',
          'const prompt = readFileSync(0, "utf8");',
          'const isHeal = prompt.includes("Failed Test Suite");',
          'writeFileSync("package.json", JSON.stringify({ name: "sample", version: isHeal ? "1.0.2" : "1.0.1" }, null, 2));',
          'console.log(isHeal ? "healed failing test" : "applied initial bump");',
        ].join("\n")
      );

      const promptSample = buildGateHealPrompt("lodash@4.17.21", {
        packageName: "lodash",
        targetVersion: "4.17.21",
        testsPassed: false,
        testExitCode: 1,
        testDurationMs: 12,
        testOutputPreview: "AssertionError: expected 1 to equal 2",
        sonar: {
          status: "FAIL",
          projectKey: "sample",
          hostUrl: "https://sonarqube.us",
          conditions: [{ metricKey: "new_bugs", status: "ERROR", actualValue: "1", errorThreshold: "0" }],
          detail: "new_bugs=1",
          checkedAt: new Date().toISOString(),
        },
        gatePassed: false,
        prAction: "blocked",
        prRef: null,
        blockReason: "tests failed",
      });
      assert.match(promptSample, /Failed Test Suite/);
      assert.match(promptSample, /new_bugs: actual=1, threshold=0/);

      const config = loadConfig(
        {
          TARGET_REPO_PATH: repo,
          STATE_DIR: stateDir,
          RUNS_DIR: runsDir,
          PR_MODE: "stage",
          MAX_GATE_HEAL_ATTEMPTS: "1",
        },
        []
      );

      const result = await runDriftWatchWorkflow({
        config,
        runId: "heal-run-1",
        epochId: "heal-ep-1",
        deps: {
          npmRunner: async (args) => {
            if (args[0] === "outdated") {
              return {
                exitCode: 1,
                stderr: "",
                stdout: JSON.stringify({
                  lodash: { current: "4.17.20", wanted: "4.17.21", latest: "4.17.21", type: "dependencies" },
                }),
              };
            }
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ vulnerabilities: {} }) };
          },
          profileFactory: (ctx) => {
            seenSessions.push(ctx.sessionId);
            return createShellSubagentProfile({
              id: "fake-heal-tirion",
              name: "Fake Heal Tirion",
              command: process.execPath,
              args: [fakeCli],
              timeoutMs: 10_000,
            });
          },
          testRunner: async () => {
            testCalls += 1;
            if (testCalls === 1) {
              return { exitCode: 1, output: "TypeError: foo is not a function", durationMs: 10 };
            }
            return { exitCode: 0, output: "all tests passing", durationMs: 10 };
          },
          sonarChecker: async () => ({
            status: "PASS",
            projectKey: "sample",
            hostUrl: "https://sonarqube.us",
            conditions: [],
            detail: "OK",
            checkedAt: new Date().toISOString(),
          }),
        },
      });

      const pkg = result.ledger.packages.lodash;
      assert.ok(pkg);
      assert.equal(pkg.healAttempts, 1);
      assert.equal(seenSessions.length, 2);
      assert.equal(seenSessions[0], seenSessions[1]);
      assert.equal(pkg.status, "updated_pr_staged");
      assert.ok(pkg.gate?.prRef && existsSync(pkg.gate.prRef));
      assert.equal(testCalls, 2);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(runsDir, { recursive: true, force: true });
    }
  });

  it("does not trigger self-healing when SonarQube status is SKIPPED", async () => {
    const repo = mkdtempSync(join(tmpdir(), "driftwatch-skipheal-repo-"));
    const stateDir = mkdtempSync(join(tmpdir(), "driftwatch-skipheal-state-"));
    const runsDir = mkdtempSync(join(tmpdir(), "driftwatch-skipheal-runs-"));
    const fakeCli = join(stateDir, "fake-tirion.mjs");
    let tirionCalls = 0;

    try {
      initGitRepo(repo);
      writeFileSync(
        fakeCli,
        'import { writeFileSync } from "node:fs"; writeFileSync("bumped.txt", "ok"); console.log("ok");'
      );

      const config = loadConfig(
        {
          TARGET_REPO_PATH: repo,
          STATE_DIR: stateDir,
          RUNS_DIR: runsDir,
          PR_MODE: "stage",
          ALLOW_SONAR_SKIP: "false",
          MAX_GATE_HEAL_ATTEMPTS: "2",
        },
        []
      );

      const result = await runDriftWatchWorkflow({
        config,
        runId: "skip-heal-1",
        epochId: "skip-heal-ep-1",
        deps: {
          npmRunner: async (args) => {
            if (args[0] === "outdated") {
              return {
                exitCode: 1,
                stderr: "",
                stdout: JSON.stringify({
                  lodash: { current: "4.17.20", wanted: "4.17.21", latest: "4.17.21", type: "dependencies" },
                }),
              };
            }
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ vulnerabilities: {} }) };
          },
          profileFactory: () => {
            tirionCalls += 1;
            return createShellSubagentProfile({
              id: "fake-tirion",
              name: "Fake Tirion",
              command: process.execPath,
              args: [fakeCli],
              timeoutMs: 10_000,
            });
          },
          testRunner: async () => ({ exitCode: 0, output: "all green", durationMs: 5 }),
          sonarChecker: async () => ({
            status: "SKIPPED",
            projectKey: "",
            hostUrl: "https://sonarqube.us",
            conditions: [],
            detail: "missing SONAR_TOKEN",
            checkedAt: new Date().toISOString(),
          }),
        },
      });

      const pkg = result.ledger.packages.lodash;
      assert.ok(pkg);
      assert.equal(pkg.healAttempts, 0);
      assert.equal(tirionCalls, 1);
      assert.equal(pkg.status, "sonar_blocked");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(runsDir, { recursive: true, force: true });
    }
  });
});

describe("SonarQube open-issue auto-fixer", () => {
  it("fixes an open SonarQube issue in an isolated worktree, stages PR, and reports it", async () => {
    const repo = mkdtempSync(join(tmpdir(), "driftwatch-sonar-repo-"));
    const stateDir = mkdtempSync(join(tmpdir(), "driftwatch-sonar-state-"));
    const runsDir = mkdtempSync(join(tmpdir(), "driftwatch-sonar-runs-"));
    const fakeCli = join(stateDir, "fake-sonar-tirion.mjs");

    try {
      initGitRepo(repo);
      writeFileSync(
        fakeCli,
        [
          'import { readFileSync, writeFileSync } from "node:fs";',
          'const prompt = readFileSync(0, "utf8");',
          'const gotRule = prompt.includes("typescript:S2486");',
          'writeFileSync("fixed-sonar.txt", gotRule ? "fixed" : "missing");',
          'console.log(gotRule ? "resolved typescript:S2486" : "missing rule");',
        ].join("\n")
      );

      const config = loadConfig(
        {
          TARGET_REPO_PATH: repo,
          STATE_DIR: stateDir,
          RUNS_DIR: runsDir,
          PR_MODE: "stage",
          ENABLE_SONAR_ISSUE_FIXER: "true",
          MAX_SONAR_ISSUES_PER_RUN: "2",
        },
        []
      );

      const result = await runDriftWatchWorkflow({
        config,
        runId: "sonar-fix-1",
        epochId: "sonar-ep-1",
        deps: {
          npmRunner: async (args) => ({
            exitCode: 0,
            stderr: "",
            stdout: args[0] === "outdated" ? "{}" : JSON.stringify({ vulnerabilities: {} }),
          }),
          sonarIssuesFetcher: async () => ({
            issues: [
              {
                key: "AY_ISSUE_1",
                rule: "typescript:S2486",
                severity: "CRITICAL",
                type: "CODE_SMELL",
                message: "Handle this exception or log why it is ignored.",
                component: "demo-proj:src/handler.ts",
                filePath: "src/handler.ts",
                line: 27,
              },
            ],
          }),
          profileFactory: () =>
            createShellSubagentProfile({
              id: "fake-sonar-tirion",
              name: "Fake Sonar Tirion",
              command: process.execPath,
              args: [fakeCli],
              timeoutMs: 10_000,
            }),
          testRunner: async () => ({ exitCode: 0, output: "all tests pass", durationMs: 8 }),
          sonarChecker: async () => ({
            status: "PASS",
            projectKey: "demo-proj",
            hostUrl: "https://sonarqube.us",
            conditions: [],
            detail: "OK",
            checkedAt: new Date().toISOString(),
          }),
        },
      });

      const issueRecord = result.ledger.sonarIssues?.AY_ISSUE_1;
      assert.ok(issueRecord);
      assert.equal(issueRecord.status, "updated_pr_staged");
      assert.ok(issueRecord.gate?.prRef && existsSync(issueRecord.gate.prRef));

      const draftJson = JSON.parse(readFileSync(issueRecord.gate.prRef, "utf8")) as {
        title: string;
        body: string;
      };
      assert.equal(draftJson.title, "fix(sonar): resolve typescript:S2486 in src/handler.ts");
      assert.match(draftJson.body, /AY_ISSUE_1/);

      const reportMd = readFileSync(result.reportMarkdownPath, "utf8");
      assert.match(reportMd, /## SonarQube Issues/);
      assert.match(reportMd, /AY_ISSUE_1/);
      assert.match(reportMd, /typescript:S2486/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(runsDir, { recursive: true, force: true });
    }
  });
});
