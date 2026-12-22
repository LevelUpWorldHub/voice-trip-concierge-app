const DEFAULT_HEALTH_TTL_MS = 60_000;
const DEFAULT_HEARTBEAT_MS = 90_000;
const DEFAULT_SLOW_MS = 30_000;
const DEFAULT_LEDGER_TTL_MS = 10 * 60_000;
const CHEAP_MODEL = "grok-3-mini-fast";

export function envString(name: string): string {
  return (process.env[name] ?? "").trim();
}

export function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function envFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Dry-run is the default outside production so local, CI, and tests never probe providers. */
export function preflightDryRun(): boolean {
  const raw = envString("PREFLIGHT_DRY_RUN").toLowerCase();
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  if (process.env.NODE_ENV === "production" && process.env.VERCEL_ENV === "production") return false;
  if (process.env.NODE_ENV === "production" && !process.env.VERCEL_ENV) return false;
  return true;
}

export function healthTtlMs(): number {
  return envInt("PREFLIGHT_HEALTH_TTL_MS", DEFAULT_HEALTH_TTL_MS);
}

export function heartbeatTimeoutMs(): number {
  return envInt("PREFLIGHT_HEARTBEAT_MS", DEFAULT_HEARTBEAT_MS);
}

export function slowThresholdMs(): number {
  return envInt("PREFLIGHT_SLOW_MS", DEFAULT_SLOW_MS);
}

export function ledgerTtlMs(): number {
  return envInt("PREFLIGHT_LEDGER_TTL_MS", DEFAULT_LEDGER_TTL_MS);
}

export function cheapModel(): string {
  return envString("PREFLIGHT_CHEAP_MODEL") || CHEAP_MODEL;
}

export function retryBackoffMs(): number[] {
  const raw = envString("PREFLIGHT_RETRY_BACKOFF_MS");
  if (!raw) return [200, 600];
  const parsed = raw
    .split(",")
    .map((item) => Number(item.trim()))
    .filter((item) => Number.isFinite(item) && item >= 0)
    .map((item) => Math.floor(item));
  return parsed.length > 0 ? parsed : [200, 600];
}

export function maxDelayRetries(): number {
  return envInt("PREFLIGHT_DELAY_RETRIES", 2);
}

export function budgetApproachRatio(): number {
  const value = envFloat("PREFLIGHT_BUDGET_APPROACH_RATIO", 0.8);
  return value > 0 && value < 1 ? value : 0.8;
}

export function sessionCap(taskType: "probe" | "generation" | "research"): number {
  switch (taskType) {
    case "probe":
      return envInt("PREFLIGHT_SESSION_CAP_PROBE", 4_000);
    case "generation":
      return envInt("PREFLIGHT_SESSION_CAP_GENERATION", 32_000);
    case "research":
      return envInt("PREFLIGHT_SESSION_CAP_RESEARCH", 64_000);
    default: {
      const exhaustive: never = taskType;
      return exhaustive;
    }
  }
}

export function pipelineCap(taskType: "probe" | "generation" | "research"): number {
  switch (taskType) {
    case "probe":
      return envInt("PREFLIGHT_PIPELINE_CAP_PROBE", 20_000);
    case "generation":
      return envInt("PREFLIGHT_PIPELINE_CAP_GENERATION", 150_000);
    case "research":
      return envInt("PREFLIGHT_PIPELINE_CAP_RESEARCH", 200_000);
    default: {
      const exhaustive: never = taskType;
      return exhaustive;
    }
  }
}

export function alertWebhookUrl(): string {
  return envString("PREFLIGHT_ALERT_WEBHOOK_URL");
}

export function alertEmail(): string {
  return envString("PREFLIGHT_ALERT_EMAIL");
}

export function alertSms(): string {
  return envString("PREFLIGHT_ALERT_SMS");
}

export function statusPageUrl(): string {
  return envString("PREFLIGHT_STATUS_URL");
}

export function fallbackUpstreamUrl(): string {
  return envString("AGENT_ROUTER_FALLBACK_UPSTREAM_URL").replace(/\/$/, "");
}

export function fallbackApiKey(): string {
  return envString("AGENT_ROUTER_FALLBACK_API_KEY");
}
