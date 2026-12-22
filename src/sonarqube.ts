import { isAbsolute, normalize } from "node:path";
import { stripTrailingChar } from "./config.js";
import type { SonarCondition, SonarGateResult, SonarIssue } from "./types.js";

export interface SonarCheckOptions {
  readonly hostUrl: string;
  readonly projectKey: string;
  readonly token: string;
  readonly branch?: string;
  readonly waitMs?: number;
  readonly pollIntervalMs?: number;
  readonly fetchImpl?: typeof fetch;
}

interface SonarApiResponse {
  readonly projectStatus?: {
    readonly status?: string;
    readonly conditions?: readonly {
      readonly metricKey?: string;
      readonly status?: string;
      readonly actualValue?: string;
      readonly errorThreshold?: string;
    }[];
  };
}

function normalizeConditions(raw: SonarApiResponse["projectStatus"]): SonarCondition[] {
  const list = raw?.conditions ?? [];
  return list.map((item) => ({
    metricKey: item.metricKey ?? "unknown",
    status: item.status ?? "UNKNOWN",
    actualValue: item.actualValue ?? "",
    errorThreshold: item.errorThreshold ?? "",
  }));
}

function skippedResult(hostUrl: string, projectKey: string, detail: string): SonarGateResult {
  return {
    status: "SKIPPED",
    projectKey,
    hostUrl,
    conditions: [],
    detail,
    checkedAt: new Date().toISOString(),
  };
}

function buildStatusUrl(hostUrl: string, projectKey: string, branch?: string): URL {
  const cleanHost = stripTrailingChar(hostUrl, "/");
  const url = new URL(`${cleanHost}/api/qualitygates/project_status`);
  url.searchParams.set("projectKey", projectKey);
  if (branch) {
    url.searchParams.set("branch", branch);
  }
  return url;
}

function buildAuthHeader(token: string): string {
  return `Basic ${Buffer.from(`${token}:`, "utf8").toString("base64")}`;
}

export async function checkSonarQualityGate(options: SonarCheckOptions): Promise<SonarGateResult> {
  if (!options.projectKey || !options.token) {
    const missing: string[] = [];
    if (!options.projectKey) missing.push("SONAR_PROJECT_KEY");
    if (!options.token) missing.push("SONAR_TOKEN");
    return skippedResult(
      options.hostUrl,
      options.projectKey,
      `SonarQube check skipped: missing ${missing.join(" and ")}.`
    );
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const url = buildStatusUrl(options.hostUrl, options.projectKey, options.branch);
  const deadline = Date.now() + (options.waitMs ?? 15_000);
  const pollMs = options.pollIntervalMs ?? 2_000;

  while (true) {
    try {
      const response = await fetchFn(url, {
        headers: {
          Authorization: buildAuthHeader(options.token),
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        return {
          status: "ERROR",
          projectKey: options.projectKey,
          hostUrl: options.hostUrl,
          conditions: [],
          detail: `SonarQube API returned HTTP ${response.status} ${response.statusText}.`,
          checkedAt: new Date().toISOString(),
        };
      }

      const payload = (await response.json()) as SonarApiResponse;
      const rawStatus = payload.projectStatus?.status ?? "NONE";
      const conditions = normalizeConditions(payload.projectStatus);

      if (rawStatus === "OK") {
        return {
          status: "PASS",
          projectKey: options.projectKey,
          hostUrl: options.hostUrl,
          conditions,
          detail: "Quality gate passed.",
          checkedAt: new Date().toISOString(),
        };
      }

      if (rawStatus === "ERROR") {
        const failedMetrics = conditions
          .filter((c) => c.status === "ERROR")
          .map((c) => `${c.metricKey}=${c.actualValue} (threshold ${c.errorThreshold})`)
          .join(", ");
        return {
          status: "FAIL",
          projectKey: options.projectKey,
          hostUrl: options.hostUrl,
          conditions,
          detail: failedMetrics
            ? `Quality gate failed: ${failedMetrics}`
            : "Quality gate returned ERROR.",
          checkedAt: new Date().toISOString(),
        };
      }

      if (Date.now() >= deadline) {
        return {
          status: "ERROR",
          projectKey: options.projectKey,
          hostUrl: options.hostUrl,
          conditions,
          detail: `SonarQube quality gate remained in status "${rawStatus}" until timeout.`,
          checkedAt: new Date().toISOString(),
        };
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, pollMs));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: "ERROR",
        projectKey: options.projectKey,
        hostUrl: options.hostUrl,
        conditions: [],
        detail: `SonarQube request failed: ${message}`,
        checkedAt: new Date().toISOString(),
      };
    }
  }
}

export interface SonarIssuesFetchOptions {
  readonly hostUrl: string;
  readonly projectKey: string;
  readonly token: string;
  readonly branch?: string;
  readonly maxIssues?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface SonarIssuesFetchResult {
  readonly issues: readonly SonarIssue[];
  readonly warning?: string;
}

interface SonarIssuesApiResponse {
  readonly issues?: readonly {
    readonly key?: string;
    readonly rule?: string;
    readonly severity?: string;
    readonly type?: string;
    readonly message?: string;
    readonly component?: string;
    readonly line?: number;
  }[];
}

function extractSafeFilePath(component: string | undefined): string | null {
  if (!component) return null;
  const colonIdx = component.indexOf(":");
  if (colonIdx === -1) return null;
  const rawPath = component.slice(colonIdx + 1).trim();
  if (!rawPath || rawPath.includes("\\") || isAbsolute(rawPath)) return null;
  const normalized = normalize(rawPath);
  if (normalized === "." || normalized.startsWith("..") || normalized.split("/").includes("..")) {
    return null;
  }
  return normalized;
}

function buildIssuesSearchUrl(options: SonarIssuesFetchOptions): URL {
  const cleanHost = stripTrailingChar(options.hostUrl, "/");
  const url = new URL(`${cleanHost}/api/issues/search`);
  url.searchParams.set("componentKeys", options.projectKey);
  url.searchParams.set("resolved", "false");
  url.searchParams.set("statuses", "OPEN,REOPENED");
  url.searchParams.set("severities", "BLOCKER,CRITICAL,MAJOR");
  url.searchParams.set("s", "SEVERITY");
  url.searchParams.set("asc", "false");
  url.searchParams.set("ps", String(options.maxIssues ?? 10));
  if (options.branch) {
    url.searchParams.set("branch", options.branch);
  }
  return url;
}

export async function fetchOpenSonarIssues(
  options: SonarIssuesFetchOptions
): Promise<SonarIssuesFetchResult> {
  if (!options.projectKey || !options.token) {
    return {
      issues: [],
      warning: "SonarQube issue scan skipped: missing SONAR_PROJECT_KEY or SONAR_TOKEN.",
    };
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const url = buildIssuesSearchUrl(options);

  try {
    const response = await fetchFn(url, {
      headers: {
        Authorization: buildAuthHeader(options.token),
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      return {
        issues: [],
        warning: `SonarQube issue search returned HTTP ${response.status} ${response.statusText}.`,
      };
    }

    const payload = (await response.json()) as SonarIssuesApiResponse;
    const issues: SonarIssue[] = [];
    for (const raw of payload.issues ?? []) {
      const filePath = extractSafeFilePath(raw.component);
      if (!raw.key || !raw.rule || !filePath) continue;
      issues.push({
        key: raw.key,
        rule: raw.rule,
        severity: raw.severity ?? "MAJOR",
        type: raw.type ?? "CODE_SMELL",
        message: raw.message ?? "",
        component: raw.component ?? "",
        filePath,
        line: typeof raw.line === "number" ? raw.line : null,
      });
    }
    return { issues };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      issues: [],
      warning: `SonarQube issue search failed: ${message}`,
    };
  }
}
