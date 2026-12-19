import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RunLogEvent } from "./types.js";

const TOKEN_PATTERNS: readonly RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\b(?:squ|sqp|sqa)_[A-Za-z0-9]{12,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:token|password|secret|api[_-]?key)\s*[:=]\s*[^\s,"'&]{6,}/gi,
];

export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let result = input;
  for (const secret of extraSecrets) {
    if (secret.length >= 6) {
      result = result.replaceAll(secret, "[REDACTED]");
    }
  }
  result = result.replaceAll(TOKEN_PATTERNS[0] as RegExp, "$1[REDACTED]");
  for (let i = 1; i < TOKEN_PATTERNS.length; i++) {
    const pattern = TOKEN_PATTERNS[i];
    if (pattern) {
      result = result.replaceAll(pattern, (match) => {
        const separatorIndex = match.search(/[:=]/);
        if (separatorIndex !== -1) {
          return `${match.slice(0, separatorIndex + 1)}[REDACTED]`;
        }
        return "[REDACTED]";
      });
    }
  }
  return result;
}

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(v, secrets);
    }
    return out;
  }
  return value;
}

export interface RunLogger {
  readonly runDir: string;
  readonly eventsPath: string;
  readonly timelinePath: string;
  readonly checkpointsPath: string;
  log(entry: Omit<RunLogEvent, "ts" | "runId" | "epochId">): RunLogEvent;
  appendCheckpointRecord(record: Record<string, unknown>): void;
}

export function createRunLogger(
  runsDir: string,
  runId: string,
  epochId: string,
  extraSecrets: readonly string[] = []
): RunLogger {
  const runDir = join(runsDir, runId);
  mkdirSync(runDir, { recursive: true });
  const eventsPath = join(runDir, "events.jsonl");
  const timelinePath = join(runDir, "timeline.log");
  const checkpointsPath = join(runDir, "checkpoints.jsonl");

  const log = (entry: Omit<RunLogEvent, "ts" | "runId" | "epochId">): RunLogEvent => {
    const ts = new Date().toISOString();
    const redactedDetails = entry.details
      ? (redactValue(entry.details, extraSecrets) as Record<string, unknown>)
      : undefined;
    const record: RunLogEvent = {
      ts,
      runId,
      epochId,
      agent: entry.agent,
      step: entry.step,
      status: entry.status,
      ...(entry.packageName ? { packageName: entry.packageName } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      ...(redactedDetails ? { details: redactedDetails } : {}),
    };
    appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, "utf8");
    const pkgLabel = entry.packageName ? ` pkg=${entry.packageName}` : "";
    const durLabel = entry.durationMs !== undefined ? ` (${entry.durationMs}ms)` : "";
    const summary = redactedDetails?.message ?? redactedDetails?.reason ?? redactedDetails?.summary ?? "";
    const suffix = typeof summary === "string" && summary.length > 0 ? ` — ${summary}` : "";
    appendFileSync(
      timelinePath,
      `${ts} [${entry.agent}] ${entry.step}:${entry.status}${pkgLabel}${durLabel}${suffix}\n`,
      "utf8"
    );
    return record;
  };

  const appendCheckpointRecord = (record: Record<string, unknown>): void => {
    const payload = { ts: new Date().toISOString(), runId, ...(redactValue(record, extraSecrets) as Record<string, unknown>) };
    appendFileSync(checkpointsPath, `${JSON.stringify(payload)}\n`, "utf8");
  };

  return { runDir, eventsPath, timelinePath, checkpointsPath, log, appendCheckpointRecord };
}
