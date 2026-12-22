import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolveExecutable } from "../exec.js";
import type { DriftWatchMemory } from "../memory.js";
import type {
  PackageCandidate,
  ScanSummary,
  SeverityLevel,
  SkippedPackage,
  UpdatePolicy,
} from "../types.js";

const execFileAsync = promisify(execFile);

const SEVERITY_RANK: Readonly<Record<SeverityLevel, number>> = {
  critical: 5,
  high: 4,
  moderate: 3,
  low: 2,
  info: 1,
};

interface NpmOutdatedEntry {
  readonly current?: string;
  readonly wanted?: string;
  readonly latest?: string;
  readonly dependent?: string;
  readonly type?: string;
}

interface NpmAuditVulnerability {
  readonly name?: string;
  readonly severity?: string;
  readonly fixAvailable?:
    | boolean
    | {
        readonly name?: string;
        readonly version?: string;
        readonly isSemVerMajor?: boolean;
      };
  readonly via?: readonly (string | { readonly title?: string; readonly name?: string })[];
}

interface NpmAuditReport {
  readonly vulnerabilities?: Record<string, NpmAuditVulnerability>;
}

export interface CommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type NpmRunner = (args: readonly string[], cwd: string) => Promise<CommandOutput>;

async function defaultNpmRunner(args: readonly string[], cwd: string): Promise<CommandOutput> {
  try {
    const { stdout, stderr } = await execFileAsync(resolveExecutable("npm"), [...args], {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    return {
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : (err.message ?? ""),
      exitCode: typeof err.code === "number" ? err.code : 1,
    };
  }
}

function parseSemverParts(version: string): [number, number, number] | null {
  const cleaned = version.trim().replace(/^[v^~>=<\s]+/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned);
  if (!match) return null;
  return [
    Number.parseInt(match[1] ?? "0", 10),
    Number.parseInt(match[2] ?? "0", 10),
    Number.parseInt(match[3] ?? "0", 10),
  ];
}

export function classifyBumpType(
  currentVersion: string,
  targetVersion: string
): "patch" | "minor" | "major" | "unknown" {
  const from = parseSemverParts(currentVersion);
  const to = parseSemverParts(targetVersion);
  if (!from || !to) return "unknown";
  if (to[0] !== from[0]) return "major";
  if (to[1] !== from[1]) return "minor";
  if (to[2] !== from[2]) return "patch";
  return "unknown";
}

function normalizeSeverity(raw: string | undefined): SeverityLevel {
  if (raw === "critical" || raw === "high" || raw === "moderate" || raw === "low" || raw === "info") {
    return raw;
  }
  return "moderate";
}

function parseJsonObject<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return null;
  }
}

function extractAdvisoryTitle(vuln: NpmAuditVulnerability): string | null {
  if (!Array.isArray(vuln.via)) return null;
  for (const item of vuln.via) {
    if (typeof item === "object" && item !== null && typeof item.title === "string") {
      return item.title;
    }
  }
  return null;
}

function extractFixVersion(vuln: NpmAuditVulnerability): string | null {
  if (typeof vuln.fixAvailable === "object" && vuln.fixAvailable !== null && vuln.fixAvailable.version) {
    return vuln.fixAvailable.version;
  }
  return null;
}

function mergeCandidates(
  outdatedRaw: Record<string, NpmOutdatedEntry>,
  auditRaw: NpmAuditReport,
  epochId: string
): PackageCandidate[] {
  const byName = new Map<string, PackageCandidate>();

  for (const [name, info] of Object.entries(outdatedRaw)) {
    const currentVersion = info.current ?? "0.0.0";
    const wantedVersion = info.wanted ?? currentVersion;
    const latestVersion = info.latest ?? wantedVersion;
    const targetVersion = latestVersion !== currentVersion ? latestVersion : wantedVersion;
    if (targetVersion === currentVersion) continue;
    byName.set(name, {
      name,
      currentVersion,
      wantedVersion,
      latestVersion,
      targetVersion,
      isOutdated: true,
      isVulnerable: false,
      severity: null,
      advisoryTitle: null,
      isDevDependency: info.type === "devDependencies",
      bumpType: classifyBumpType(currentVersion, targetVersion),
      idempotencyKey: `${epochId}:${name}@${targetVersion}`,
    });
  }

  for (const [name, vuln] of Object.entries(auditRaw.vulnerabilities ?? {})) {
    const existing = byName.get(name);
    const fixVersion = extractFixVersion(vuln);
    const severity = normalizeSeverity(vuln.severity);
    const advisoryTitle = extractAdvisoryTitle(vuln);
    if (existing) {
      const targetVersion = fixVersion ?? existing.targetVersion;
      byName.set(name, {
        ...existing,
        targetVersion,
        isVulnerable: true,
        severity,
        advisoryTitle,
        bumpType: classifyBumpType(existing.currentVersion, targetVersion),
        idempotencyKey: `${epochId}:${name}@${targetVersion}`,
      });
    } else if (fixVersion) {
      byName.set(name, {
        name,
        currentVersion: "installed",
        wantedVersion: fixVersion,
        latestVersion: fixVersion,
        targetVersion: fixVersion,
        isOutdated: false,
        isVulnerable: true,
        severity,
        advisoryTitle,
        isDevDependency: false,
        bumpType: "unknown",
        idempotencyKey: `${epochId}:${name}@${fixVersion}`,
      });
    }
  }

  return Array.from(byName.values());
}

export function matchesPolicy(candidate: PackageCandidate, policy: UpdatePolicy): boolean {
  switch (policy) {
    case "all":
      return true;
    case "security-only":
      return candidate.isVulnerable;
    case "patch":
      return candidate.bumpType === "patch";
    case "minor":
      return candidate.bumpType === "patch" || candidate.bumpType === "minor";
    case "security-and-minor":
      return candidate.isVulnerable || candidate.bumpType === "patch" || candidate.bumpType === "minor";
  }
}

function compareCandidates(a: PackageCandidate, b: PackageCandidate): number {
  const sevA = a.severity ? SEVERITY_RANK[a.severity] : 0;
  const sevB = b.severity ? SEVERITY_RANK[b.severity] : 0;
  if (sevA !== sevB) return sevB - sevA;
  if (a.isVulnerable !== b.isVulnerable) return a.isVulnerable ? -1 : 1;
  return a.name.localeCompare(b.name);
}

export interface ScanDependenciesOptions {
  readonly targetRepoPath: string;
  readonly epochId: string;
  readonly policy: UpdatePolicy;
  readonly maxUpdates: number;
  readonly memory: DriftWatchMemory;
  readonly cooldownHours: number;
  readonly npmRunner?: NpmRunner;
}

export async function runScannerAgent(options: ScanDependenciesOptions): Promise<ScanSummary> {
  const warnings: string[] = [];
  if (!existsSync(join(options.targetRepoPath, "package.json"))) {
    return {
      scannedAt: new Date().toISOString(),
      targetRepoPath: options.targetRepoPath,
      totalOutdated: 0,
      totalVulnerable: 0,
      candidates: [],
      skippedByPolicy: [],
      skippedByMemory: [],
      warnings: [`No package.json found at ${options.targetRepoPath}.`],
    };
  }

  const runNpm = options.npmRunner ?? defaultNpmRunner;
  const [outdatedRes, auditRes] = await Promise.all([
    runNpm(["outdated", "--json", "--long"], options.targetRepoPath),
    runNpm(["audit", "--json"], options.targetRepoPath),
  ]);

  const outdatedParsed = parseJsonObject<Record<string, NpmOutdatedEntry>>(outdatedRes.stdout);
  if (!outdatedParsed && outdatedRes.stderr.trim().length > 0) {
    warnings.push(`npm outdated warning: ${outdatedRes.stderr.trim().slice(0, 200)}`);
  }

  const auditParsed = parseJsonObject<NpmAuditReport>(auditRes.stdout);
  if (!auditParsed && auditRes.stderr.trim().length > 0) {
    warnings.push(`npm audit warning: ${auditRes.stderr.trim().slice(0, 200)}`);
  }

  const merged = mergeCandidates(outdatedParsed ?? {}, auditParsed ?? {}, options.epochId).sort(
    compareCandidates
  );

  const totalOutdated = merged.filter((item) => item.isOutdated).length;
  const totalVulnerable = merged.filter((item) => item.isVulnerable).length;
  const skippedByPolicy: SkippedPackage[] = [];
  const skippedByMemory: SkippedPackage[] = [];
  const eligible: PackageCandidate[] = [];

  for (const candidate of merged) {
    if (!matchesPolicy(candidate, options.policy)) {
      skippedByPolicy.push({
        name: candidate.name,
        targetVersion: candidate.targetVersion,
        reason: `excluded by UPDATE_POLICY=${options.policy} (bump=${candidate.bumpType}, vulnerable=${candidate.isVulnerable})`,
      });
      continue;
    }

    const memDecision = await options.memory.shouldSkip(
      candidate.name,
      candidate.targetVersion,
      options.cooldownHours
    );
    if (memDecision.skip) {
      skippedByMemory.push({
        name: candidate.name,
        targetVersion: candidate.targetVersion,
        reason: memDecision.reason,
      });
      continue;
    }

    eligible.push(candidate);
  }

  const candidates = eligible.slice(0, options.maxUpdates);
  if (eligible.length > options.maxUpdates) {
    warnings.push(
      `Capped updates to ${options.maxUpdates} of ${eligible.length} eligible package(s).`
    );
  }

  return {
    scannedAt: new Date().toISOString(),
    targetRepoPath: options.targetRepoPath,
    totalOutdated,
    totalVulnerable,
    candidates,
    skippedByPolicy,
    skippedByMemory,
    warnings,
  };
}
