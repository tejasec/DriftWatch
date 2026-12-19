import type { SonarCondition, SonarGateResult } from "./types.js";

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
  const cleanHost = hostUrl.replace(/\/+$/, "");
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
