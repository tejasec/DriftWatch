import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileSubagentSessionStore,
  SubagentSupervisor,
  createShellSubagentProfile,
} from "@future-agi/omega-core";
import { readCheckpoint } from "./checkpoint.js";
import { loadConfig } from "./config.js";
import { resolveExecutable } from "./exec.js";
import { triggerOmegaDurableDueRun } from "./scheduler.js";
import { runDriftWatchWorkflow } from "./workflow.js";

const THIS_FILE = fileURLToPath(import.meta.url);

function countEffects(effectsPath: string, key: string): number {
  if (!existsSync(effectsPath)) return 0;
  return readFileSync(effectsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { step?: string })
    .filter((entry) => entry.step === key).length;
}

function initDemoRepo(repoDir: string): void {
  const gitBin = resolveExecutable("git");
  mkdirSync(repoDir, { recursive: true });
  execFileSync(gitBin, ["init", "-b", "main"], { cwd: repoDir });
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify(
      {
        name: "demo-target",
        version: "1.0.0",
        dependencies: { "alpha-lib": "1.0.0", "beta-lib": "2.0.0" },
      },
      null,
      2
    )
  );
  execFileSync(gitBin, ["add", "."], { cwd: repoDir });
  execFileSync(
    gitBin,
    ["-c", "user.name=Demo", "-c", "user.email=demo@example.com", "commit", "-m", "init"],
    { cwd: repoDir }
  );
}

async function runCrashChild(demoRoot: string): Promise<void> {
  const repoDir = join(demoRoot, "repo");
  const stateDir = join(demoRoot, "state");
  const runsDir = join(demoRoot, "runs");
  const effectsPath = join(demoRoot, "effects.jsonl");
  const fakeCli = join(demoRoot, "fake-tirion.mjs");
  const config = loadConfig(
    {
      TARGET_REPO_PATH: repoDir,
      STATE_DIR: stateDir,
      RUNS_DIR: runsDir,
      ALLOW_SONAR_SKIP: "true",
    },
    []
  );
  await runDriftWatchWorkflow({
    config,
    runId: "demo-crash-run",
    epochId: "demo-epoch-1",
    resume: false,
    deps: {
      npmRunner: async (args) => {
        if (args[0] === "outdated") {
          appendFileSync(effectsPath, `${JSON.stringify({ step: "scan" })}\n`);
          return {
            exitCode: 1,
            stderr: "",
            stdout: JSON.stringify({
              "alpha-lib": { current: "1.0.0", wanted: "1.0.1", latest: "1.0.1", type: "dependencies" },
              "beta-lib": { current: "2.0.0", wanted: "2.1.0", latest: "2.1.0", type: "dependencies" },
            }),
          };
        }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ vulnerabilities: {} }) };
      },
      profileFactory: (ctx) =>
        createShellSubagentProfile({
          id: `demo-tirion-${ctx.candidate.name}`,
          name: "Demo Tirion",
          command: process.execPath,
          args: [fakeCli, ctx.candidate.name, effectsPath, "--hang-on-beta"],
          timeoutMs: 30_000,
        }),
    },
  });
}

export async function runPullThePlugDemo(): Promise<{
  readonly scanCalls: number;
  readonly alphaCalls: number;
  readonly betaCalls: number;
  readonly resumed: boolean;
  readonly reportPath: string;
}> {
  const demoRoot = mkdtempSync(join(tmpdir(), "driftwatch-crash-demo-"));
  const repoDir = join(demoRoot, "repo");
  const stateDir = join(demoRoot, "state");
  const runsDir = join(demoRoot, "runs");
  const effectsPath = join(demoRoot, "effects.jsonl");
  const fakeCli = join(demoRoot, "fake-tirion.mjs");

  try {
    initDemoRepo(repoDir);
    writeFileSync(
      fakeCli,
      [
        'import { appendFileSync, writeFileSync } from "node:fs";',
        'const pkg = process.argv[2];',
        'const effectsPath = process.argv[3];',
        'const hang = process.argv[4] === "--hang-on-beta" && pkg === "beta-lib";',
        'appendFileSync(effectsPath, JSON.stringify({ step: "update:" + pkg }) + "\\n");',
        'if (hang) { await new Promise(() => setInterval(() => {}, 1000)); }',
        'writeFileSync("bump-" + pkg + ".txt", "updated");',
        'console.log("updated " + pkg);',
      ].join("\n")
    );

    const child = spawn(
      process.execPath,
      ["--import", "tsx", THIS_FILE, "--demo-child", demoRoot],
      { stdio: "ignore" }
    );
    const exited = new Promise<{ signal: NodeJS.Signals | null }>((resolveExit) => {
      child.once("exit", (_code, signal) => resolveExit({ signal }));
    });

    const deadline = Date.now() + 20_000;
    while (countEffects(effectsPath, "update:beta-lib") === 0) {
      if (child.exitCode !== null || Date.now() > deadline) {
        throw new Error("Crash demo child never reached beta-lib update.");
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 40));
    }

    child.kill("SIGKILL");
    const killInfo = await exited;
    const saved = readCheckpoint<{ phase: string; superstep: number; completedNodeIds: string[]; nextNodeIds: string[] }>(
      stateDir,
      "demo-crash-run"
    );
    console.log(
      `[demo:crash] killed child with ${killInfo.signal} during beta-lib; checkpoint superstep=${saved?.checkpoint.superstep} completed=[${saved?.checkpoint.completedNodeIds.join(", ")}] next=[${saved?.checkpoint.nextNodeIds.join(", ")}]`
    );

    const config = loadConfig(
      {
        TARGET_REPO_PATH: repoDir,
        STATE_DIR: stateDir,
        RUNS_DIR: runsDir,
        ALLOW_SONAR_SKIP: "true",
      },
      []
    );
    const result = await runDriftWatchWorkflow({
      config,
      runId: "demo-crash-run",
      epochId: "demo-epoch-1",
      resume: true,
      deps: {
        npmRunner: async () => {
          appendFileSync(effectsPath, `${JSON.stringify({ step: "scan" })}\n`);
          throw new Error("scan_dependencies must NOT re-run after resume!");
        },
        profileFactory: (ctx) =>
          createShellSubagentProfile({
            id: `demo-tirion-${ctx.candidate.name}`,
            name: "Demo Tirion",
            command: process.execPath,
            args: [fakeCli, ctx.candidate.name, effectsPath],
            timeoutMs: 10_000,
          }),
        testRunner: async () => ({ exitCode: 0, output: "all tests passed", durationMs: 5 }),
        sonarChecker: async () => ({
          status: "PASS",
          projectKey: "demo-target",
          hostUrl: "https://sonarqube.us",
          conditions: [],
          detail: "OK",
          checkedAt: new Date().toISOString(),
        }),
      },
    });

    const scanCalls = countEffects(effectsPath, "scan");
    const alphaCalls = countEffects(effectsPath, "update:alpha-lib");
    const betaCalls = countEffects(effectsPath, "update:beta-lib");
    console.log(
      `[demo:crash] resumed=${result.resumed} status=${result.status} scanCalls=${scanCalls} alphaCalls=${alphaCalls} betaCalls=${betaCalls}`
    );
    console.log(`[demo:crash] report:\n${readFileSync(result.reportMarkdownPath, "utf8")}`);
    return { scanCalls, alphaCalls, betaCalls, resumed: result.resumed, reportPath: result.reportMarkdownPath };
  } finally {
    rmSync(demoRoot, { recursive: true, force: true });
  }
}

async function runRecoverCommand(): Promise<void> {
  const config = loadConfig(process.env, process.argv.slice(3));
  const storePath = join(config.stateDir, "subagent-sessions.json");
  if (!existsSync(storePath)) {
    console.log(`[recover] No subagent session store at ${storePath}.`);
    return;
  }
  const store = new FileSubagentSessionStore(storePath);
  const supervisor = new SubagentSupervisor({ store });
  try {
    const swept = await supervisor.sweepStaleSessions("operator ran driftwatch recover");
    const all = await store.list();
    console.log(`[recover] Total sessions=${all.length}, sweptStale=${swept.length}.`);
    for (const session of all) {
      console.log(`  - ${session.id}: ${session.status}`);
    }
  } finally {
    supervisor.dispose();
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (cmd === "--demo-child" && process.argv[3]) {
    await runCrashChild(process.argv[3]);
    return;
  }
  if (cmd === "demo-crash") {
    const summary = await runPullThePlugDemo();
    if (summary.scanCalls !== 1 || summary.alphaCalls !== 1 || summary.betaCalls < 2) {
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === "recover") {
    await runRecoverCommand();
    return;
  }
  if (cmd === "schedule-tick") {
    const config = loadConfig(process.env, process.argv.slice(3));
    const res = triggerOmegaDurableDueRun(process.cwd(), config.scheduleFile);
    console.log(res.output);
    if (!res.ok) process.exitCode = 1;
    return;
  }
  console.error("Usage: tsx src/cli-tools.ts <demo-crash | recover | schedule-tick>");
  process.exitCode = 2;
}

const isMain = Boolean(process.argv[1]) && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]!);
if (isMain) {
  main().catch((error) => {
    console.error("[cli-tools] Error:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
