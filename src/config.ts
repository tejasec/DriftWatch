import { isAbsolute, relative, resolve } from "node:path";
import type { DriftWatchConfig, PrMode, UpdatePolicy } from "./types.js";

const VALID_PR_MODES = new Set<PrMode>(["stage", "github"]);
const VALID_POLICIES = new Set<UpdatePolicy>([
  "security-only",
  "patch",
  "minor",
  "security-and-minor",
  "all",
]);

function readFlagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) return undefined;
  return next;
}

function parsePositiveInt(raw: string | undefined, fallback: number, min = 1, max = 86_400_000): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return fallback;
}

function parsePrMode(raw: string | undefined): PrMode {
  const candidate = (raw ?? "stage").trim().toLowerCase() as PrMode;
  if (!VALID_PR_MODES.has(candidate)) {
    throw new Error(`Invalid PR_MODE "${raw}". Expected "stage" or "github".`);
  }
  return candidate;
}

function parseUpdatePolicy(raw: string | undefined): UpdatePolicy {
  const candidate = (raw ?? "security-and-minor").trim().toLowerCase() as UpdatePolicy;
  if (!VALID_POLICIES.has(candidate)) {
    throw new Error(
      `Invalid UPDATE_POLICY "${raw}". Expected one of: ${Array.from(VALID_POLICIES).join(", ")}.`
    );
  }
  return candidate;
}

export function stripTrailingChar(value: string, char: string): string {
  if (char.length === 0) return value;
  let end = value.length;
  while (end > 0 && value[end - 1] === char) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function trimChar(value: string, char: string): string {
  if (char.length === 0) return value;
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === char) {
    start += 1;
  }
  while (end > start && value[end - 1] === char) {
    end -= 1;
  }
  return value.slice(start, end);
}

function normalizeUrlBase(raw: string | undefined, fallback: string): string {
  const value = (raw ?? fallback).trim();
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Invalid URL protocol for "${value}". Expected http or https.`);
  }
  return stripTrailingChar(value, "/");
}

export function sanitizeSlug(value: string): string {
  const replaced = value.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
  const slug = trimChar(replaced, "-");
  return slug || "item";
}

export function ensureWithinDir(baseDir: string, targetPath: string): string {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(resolvedBase, targetPath);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Path "${targetPath}" escapes allowed directory "${resolvedBase}".`);
  }
  return resolvedTarget;
}

export function collectSecretValues(config: DriftWatchConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates = [
    config.sonarToken,
    config.morningReportWebhookUrl,
    env.GITHUB_TOKEN ?? "",
    env.GH_TOKEN ?? "",
    env.OPENAI_API_KEY ?? "",
    env.ANTHROPIC_API_KEY ?? "",
    env.GEMINI_API_KEY ?? "",
    env.GOOGLE_API_KEY ?? "",
    env.SONAR_TOKEN ?? "",
  ];
  return candidates.filter((value) => value.length >= 6);
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv.slice(2),
  cwd: string = process.cwd()
): DriftWatchConfig {
  const targetArg = readFlagValue(argv, "--target");
  const targetRepoPath = resolve(cwd, targetArg ?? env.TARGET_REPO_PATH ?? "./fixtures/sample-target");
  const runsDir = resolve(cwd, env.RUNS_DIR ?? "./runs");
  const stateDir = resolve(cwd, env.STATE_DIR ?? "./state");
  const scheduleFile = resolve(cwd, readFlagValue(argv, "--schedule-file") ?? env.SCHEDULE_FILE ?? "./schedule.json");
  const crashAfterRaw = readFlagValue(argv, "--simulate-crash-after") ?? env.SIMULATE_CRASH_AFTER_UPDATES;
  const simulateCrashAfterUpdates =
    crashAfterRaw !== undefined ? parsePositiveInt(crashAfterRaw, 0, 0, 100) : undefined;

  return {
    targetRepoPath,
    prMode: parsePrMode(readFlagValue(argv, "--pr-mode") ?? env.PR_MODE),
    githubBaseBranch: (env.GITHUB_BASE_BRANCH ?? "main").trim() || "main",
    updatePolicy: parseUpdatePolicy(env.UPDATE_POLICY),
    maxUpdatesPerRun: parsePositiveInt(env.MAX_UPDATES_PER_RUN, 5, 1, 50),
    memoryCooldownHours: parsePositiveInt(env.MEMORY_COOLDOWN_HOURS, 24, 1, 720),
    runIntervalMs: parsePositiveInt(env.RUN_INTERVAL_MS, 3_600_000, 1_000, 604_800_000),
    tirionBin: (env.TIRION_BIN ?? "tirion").trim() || "tirion",
    tirionAccess: (env.TIRION_ACCESS ?? "workspace").trim() || "workspace",
    tirionPermissionMode: (env.TIRION_PERMISSION_MODE ?? "allow-and-record").trim() || "allow-and-record",
    tirionAllowNetwork: (env.TIRION_ALLOW_NETWORK ?? "registry.npmjs.org").trim(),
    tirionTimeoutSec: parsePositiveInt(env.TIRION_TIMEOUT_SEC, 300, 10, 3_600),
    tirionModel: (env.TIRION_MODEL ?? "").trim(),
    targetTestCmd: (env.TARGET_TEST_CMD ?? "npm test").trim() || "npm test",
    sonarHostUrl: normalizeUrlBase(env.SONAR_HOST_URL, "https://sonarqube.us"),
    sonarProjectKey: (env.SONAR_PROJECT_KEY ?? "").trim(),
    sonarToken: (env.SONAR_TOKEN ?? "").trim(),
    targetSonarWaitMs: parsePositiveInt(env.TARGET_SONAR_WAIT_MS, 60_000, 1_000, 600_000),
    allowSonarSkip: parseBoolean(env.ALLOW_SONAR_SKIP, false),
    maxGateHealAttempts: parsePositiveInt(env.MAX_GATE_HEAL_ATTEMPTS, 1, 0, 2),
    enableSonarIssueFixer: parseBoolean(env.ENABLE_SONAR_ISSUE_FIXER, true),
    maxSonarIssuesPerRun: parsePositiveInt(env.MAX_SONAR_ISSUES_PER_RUN, 2, 0, 10),
    omegaModel: (env.OMEGA_LIVE_MODEL ?? env.OMEGA_MODEL ?? "").trim(),
    morningReportWebhookUrl: (env.MORNING_REPORT_WEBHOOK_URL ?? "").trim(),
    runsDir,
    stateDir,
    scheduleFile,
    dryRun: argv.includes("--dry-run"),
    ...(simulateCrashAfterUpdates !== undefined ? { simulateCrashAfterUpdates } : {}),
  };
}
