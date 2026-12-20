import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBranchName,
  commitWorktreeChanges,
  ensureWorktree,
  getChangedFiles,
  isGitRepository,
  removeWorktree,
} from "./git-worktree.js";
import { checkSonarQualityGate } from "./sonarqube.js";

function initTempRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
    { cwd: dir }
  );
}

describe("git-worktree", () => {
  it("creates, reuses, commits, and removes an isolated update worktree", async () => {
    const repo = mkdtempSync(join(tmpdir(), "driftwatch-repo-"));
    const stateDir = mkdtempSync(join(tmpdir(), "driftwatch-state-"));
    try {
      initTempRepo(repo);
      assert.equal(await isGitRepository(repo), true);
      assert.equal(buildBranchName("@scope/pkg", "2.1.0"), "driftwatch/scope-pkg-2-1-0");

      const first = await ensureWorktree({
        repoPath: repo,
        stateDir,
        runId: "run-1",
        packageName: "lodash",
        targetVersion: "4.17.21",
        baseBranch: "main",
      });
      assert.equal(first.reused, false);
      assert.ok(existsSync(first.worktreePath));

      const second = await ensureWorktree({
        repoPath: repo,
        stateDir,
        runId: "run-1",
        packageName: "lodash",
        targetVersion: "4.17.21",
        baseBranch: "main",
      });
      assert.equal(second.reused, true);

      writeFileSync(join(first.worktreePath, "package.json"), JSON.stringify({ name: "demo", version: "1.0.1" }));
      const changed = await getChangedFiles(first.worktreePath);
      assert.deepEqual(changed, ["package.json"]);

      const committed = await commitWorktreeChanges(first.worktreePath, "chore(deps): bump lodash");
      assert.equal(committed.committed, true);
      assert.ok(committed.commitSha);

      await removeWorktree(repo, first.worktreePath);
      assert.equal(existsSync(first.worktreePath), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("sonarqube", () => {
  it("returns SKIPPED when credentials are missing", async () => {
    const result = await checkSonarQualityGate({
      hostUrl: "https://sonarqube.us",
      projectKey: "",
      token: "",
    });
    assert.equal(result.status, "SKIPPED");
    assert.match(result.detail, /SONAR_PROJECT_KEY/);
  });

  it("parses PASS and FAIL quality gate responses", async () => {
    const okFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          projectStatus: {
            status: "OK",
            conditions: [{ metricKey: "new_coverage", status: "OK", actualValue: "88", errorThreshold: "80" }],
          },
        }),
        { status: 200 }
      );
    const pass = await checkSonarQualityGate({
      hostUrl: "https://sonarqube.us",
      projectKey: "demo-proj",
      token: "squ_dummy_token_value",
      fetchImpl: okFetch,
    });
    assert.equal(pass.status, "PASS");

    const failFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          projectStatus: {
            status: "ERROR",
            conditions: [{ metricKey: "new_bugs", status: "ERROR", actualValue: "2", errorThreshold: "0" }],
          },
        }),
        { status: 200 }
      );
    const fail = await checkSonarQualityGate({
      hostUrl: "https://sonarqube.us",
      projectKey: "demo-proj",
      token: "squ_dummy_token_value",
      fetchImpl: failFetch,
    });
    assert.equal(fail.status, "FAIL");
    assert.match(fail.detail, /new_bugs=2/);
  });

  it("reports HTTP errors clearly", async () => {
    const errFetch: typeof fetch = async () => new Response("Unauthorized", { status: 401, statusText: "Unauthorized" });
    const res = await checkSonarQualityGate({
      hostUrl: "https://sonarqube.us",
      projectKey: "demo-proj",
      token: "squ_dummy_token_value",
      fetchImpl: errFetch,
    });
    assert.equal(res.status, "ERROR");
    assert.match(res.detail, /401/);
  });
});
