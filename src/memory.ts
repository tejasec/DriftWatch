import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { FileMemoryStore, type MemoryRecord } from "@future-agi/omega-memory";
import type { PackageOutcomeStatus } from "./types.js";

const WORKSPACE_ID = "dependency-night-watch";

const PR_COMPLETE_STATUSES = new Set<PackageOutcomeStatus>([
  "updated_pr_opened",
  "updated_pr_staged",
  "updated_verified",
]);

const FAILURE_STATUSES = new Set<PackageOutcomeStatus>([
  "update_failed",
  "tests_failed",
  "sonar_failed",
  "sonar_blocked",
]);

export interface MemoryOutcomeInput {
  readonly packageName: string;
  readonly targetVersion: string;
  readonly status: PackageOutcomeStatus;
  readonly reason: string;
  readonly at?: Date;
}

export interface MemorySkipDecision {
  readonly skip: boolean;
  readonly reason: string;
}

export class NightWatchMemory {
  private readonly store: FileMemoryStore;

  constructor(filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.store = new FileMemoryStore(filePath);
  }

  async recordPackageOutcome(input: MemoryOutcomeInput): Promise<MemoryRecord> {
    const at = (input.at ?? new Date()).toISOString();
    const kind = FAILURE_STATUSES.has(input.status) ? "episodic" : "semantic";
    return this.store.put({
      kind,
      scope: "workspace",
      workspaceId: WORKSPACE_ID,
      content: `${input.packageName}@${input.targetVersion} => ${input.status}: ${input.reason}`,
      tags: ["dependency-outcome", input.packageName, input.status],
      importance: FAILURE_STATUSES.has(input.status) ? 0.8 : 0.9,
      metadata: {
        packageName: input.packageName,
        targetVersion: input.targetVersion,
        status: input.status,
        reason: input.reason,
        recordedAt: at,
      },
    });
  }

  async recordCrashRecovery(summary: string, runId: string): Promise<MemoryRecord> {
    return this.store.put({
      kind: "episodic",
      scope: "workspace",
      workspaceId: WORKSPACE_ID,
      content: `Crash recovery in run ${runId}: ${summary}`,
      tags: ["crash-recovery", runId],
      importance: 0.95,
      metadata: {
        runId,
        recordedAt: new Date().toISOString(),
      },
    });
  }

  async shouldSkip(
    packageName: string,
    targetVersion: string,
    cooldownHours: number,
    now: Date = new Date()
  ): Promise<MemorySkipDecision> {
    const records = await this.listWorkspaceRecords();
    const matching = records
      .filter(
        (record) =>
          record.metadata?.packageName === packageName &&
          record.metadata?.targetVersion === targetVersion
      )
      .sort((a, b) => String(b.metadata?.recordedAt ?? b.createdAt).localeCompare(String(a.metadata?.recordedAt ?? a.createdAt)));

    const latest = matching[0];
    if (!latest) return { skip: false, reason: "" };

    const status = latest.metadata?.status as PackageOutcomeStatus | undefined;
    const reason = String(latest.metadata?.reason ?? "previous run");
    if (status && PR_COMPLETE_STATUSES.has(status)) {
      return {
        skip: true,
        reason: `already handled (${status}: ${reason})`,
      };
    }

    if (status && FAILURE_STATUSES.has(status)) {
      const recordedMs = Date.parse(String(latest.metadata?.recordedAt ?? latest.createdAt));
      const cooldownMs = cooldownHours * 3_600_000;
      if (!Number.isNaN(recordedMs) && now.getTime() - recordedMs < cooldownMs) {
        const remainingHours = Math.ceil((cooldownMs - (now.getTime() - recordedMs)) / 3_600_000);
        return {
          skip: true,
          reason: `in ${cooldownHours}h cooldown after ${status} (${reason}); ~${remainingHours}h left`,
        };
      }
    }

    return { skip: false, reason: "" };
  }

  async getHighlights(limit = 5): Promise<string[]> {
    const records = await this.listWorkspaceRecords();
    return records
      .slice(-limit)
      .reverse()
      .map((record) => record.content);
  }

  private async listWorkspaceRecords(): Promise<MemoryRecord[]> {
    const all = await this.store.list("workspace", { identity: { workspaceId: WORKSPACE_ID } });
    return all.filter((record) => record.workspaceId === WORKSPACE_ID);
  }
}
