import { emitAlert } from "@/lib/server/preflight/alert";
import { appendAudit } from "@/lib/server/preflight/audit-log";
import {
  fallbackApiKey,
  fallbackUpstreamUrl,
  healthTtlMs,
  preflightDryRun,
  statusPageUrl,
} from "@/lib/server/preflight/config";
import { fingerprintSecret, redactSecrets } from "@/lib/server/preflight/redact";
import type { HealthSnapshot } from "@/lib/server/preflight/types";

const cache = new Map<string, HealthSnapshot>();

export function resetHealthRegistry(): void {
  cache.clear();
}

export function getHealthSnapshot(fingerprint: string): HealthSnapshot | undefined {
  const snapshot = cache.get(fingerprint);
  if (!snapshot) return undefined;
  if (Date.now() > snapshot.expiresAt) return undefined;
  return { ...snapshot, models: [...snapshot.models] };
}

export async function checkProviderHealth(input: {
  provider: string;
  apiKey: string;
  model: string;
  allowedModels: string[];
  upstreamBase: string;
  fetchImpl: typeof fetch;
  taskId: string;
}): Promise<
  | { ok: true; snapshot: HealthSnapshot; model: string; upstreamBase: string; apiKey: string; fallbackUsed: boolean }
  | { ok: false; reason: string }
> {
  const primary = await probeProvider(input);
  if (primary.healthy && modelAllowed(primary, input.model, input.allowedModels)) {
    appendAudit({
      gate: "health",
      decision: primary.dryRun ? "dry_run" : "allow",
      reason: primary.reason,
      taskId: input.taskId,
      details: { provider: primary.provider, fingerprint: primary.fingerprint, model: input.model },
    });
    return {
      ok: true,
      snapshot: primary,
      model: input.model,
      upstreamBase: input.upstreamBase,
      apiKey: input.apiKey,
      fallbackUsed: false,
    };
  }

  if (primary.healthy) {
    const fallbackModel = input.allowedModels.find((model) => modelAllowed(primary, model, input.allowedModels));
    if (fallbackModel) {
      const reason = `Model ${input.model} is outside the key scope; falling back to ${fallbackModel}.`;
      appendAudit({
        gate: "health",
        decision: "fallback",
        reason,
        taskId: input.taskId,
        details: { fingerprint: primary.fingerprint, requested: input.model, fallbackModel },
      });
      return {
        ok: true,
        snapshot: primary,
        model: fallbackModel,
        upstreamBase: input.upstreamBase,
        apiKey: input.apiKey,
        fallbackUsed: true,
      };
    }
  }

  const fallbackUrl = fallbackUpstreamUrl();
  const fallbackKey = fallbackApiKey();
  if (fallbackUrl && fallbackKey) {
    const secondary = await probeProvider({
      ...input,
      provider: "fallback",
      apiKey: fallbackKey,
      upstreamBase: fallbackUrl,
    });
    if (secondary.healthy && modelAllowed(secondary, input.model, input.allowedModels)) {
      const reason = `Primary provider unhealthy (${primary.reason}); falling back to ${fallbackUrl}.`;
      appendAudit({
        gate: "health",
        decision: "fallback",
        reason,
        taskId: input.taskId,
        details: { primary: primary.reason, fingerprint: secondary.fingerprint },
      });
      await emitAlert(
        {
          title: "Primary LLM provider unhealthy",
          diagnosis: reason,
          taskId: input.taskId,
          gate: "health",
        },
        input.fetchImpl,
      );
      return {
        ok: true,
        snapshot: secondary,
        model: input.model,
        upstreamBase: fallbackUrl,
        apiKey: fallbackKey,
        fallbackUsed: true,
      };
    }
  }

  const reason = primary.healthy
    ? `Model ${input.model} is not available to this API key.`
    : primary.reason;
  appendAudit({
    gate: "health",
    decision: "halt",
    reason,
    taskId: input.taskId,
    details: { provider: input.provider, fingerprint: primary.fingerprint },
  });
  await emitAlert(
    {
      title: "Preflight health gate halted the request",
      diagnosis: reason,
      taskId: input.taskId,
      gate: "health",
    },
    input.fetchImpl,
  );
  return { ok: false, reason };
}

async function probeProvider(input: {
  provider: string;
  apiKey: string;
  model: string;
  allowedModels: string[];
  upstreamBase: string;
  fetchImpl: typeof fetch;
  taskId: string;
}): Promise<HealthSnapshot> {
  const fingerprint = fingerprintSecret(input.apiKey);
  const cached = getHealthSnapshot(`${input.provider}:${fingerprint}`);
  if (cached) return cached;

  const now = Date.now();
  const ttl = healthTtlMs();
  if (!input.apiKey) {
    return store(input.provider, fingerprint, {
      healthy: false,
      reason: "API key is missing.",
      models: [],
      now,
      ttl,
      dryRun: preflightDryRun(),
    });
  }

  if (preflightDryRun()) {
    return store(input.provider, fingerprint, {
      healthy: true,
      reason: "Dry-run skipped the live key probe and treated a present key as healthy.",
      models: input.allowedModels,
      now,
      ttl,
      dryRun: true,
    });
  }

  try {
    const keyResponse = await input.fetchImpl(`${input.upstreamBase.replace(/\/$/, "")}/api-key`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${input.apiKey}`,
      },
    });
    const keyPayload = (await keyResponse.json().catch(() => ({}))) as {
      api_key_blocked?: unknown;
      api_key_disabled?: unknown;
      team_blocked?: unknown;
      acls?: unknown;
    };
    if (!keyResponse.ok) {
      return store(input.provider, fingerprint, {
        healthy: false,
        reason: `API key probe failed with HTTP ${keyResponse.status}.`,
        models: [],
        now,
        ttl,
        dryRun: false,
      });
    }
    if (keyPayload.api_key_blocked === true || keyPayload.api_key_disabled === true || keyPayload.team_blocked === true) {
      return store(input.provider, fingerprint, {
        healthy: false,
        reason: "API key probe reported the key or team as blocked or disabled.",
        models: [],
        now,
        ttl,
        dryRun: false,
      });
    }

    const models = await listModels(input);
    const status = await readStatusFlag(input.fetchImpl);
    if (!status.ok) {
      return store(input.provider, fingerprint, {
        healthy: false,
        reason: status.reason,
        models,
        now,
        ttl,
        dryRun: false,
      });
    }

    return store(input.provider, fingerprint, {
      healthy: true,
      reason: `API key fingerprint ${fingerprint} is valid; ${models.length} models visible.`,
      models: models.length > 0 ? models : input.allowedModels,
      now,
      ttl,
      dryRun: false,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "probe failed";
    return store(input.provider, fingerprint, {
      healthy: false,
      reason: `API key probe could not reach the provider: ${redactSecrets(message, input.apiKey)}`,
      models: [],
      now,
      ttl,
      dryRun: false,
    });
  }
}

async function listModels(input: {
  apiKey: string;
  allowedModels: string[];
  upstreamBase: string;
  fetchImpl: typeof fetch;
}): Promise<string[]> {
  try {
    const response = await input.fetchImpl(`${input.upstreamBase.replace(/\/$/, "")}/models`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${input.apiKey}`,
      },
    });
    if (!response.ok) return input.allowedModels;
    const payload = (await response.json().catch(() => ({}))) as {
      data?: Array<{ id?: unknown }>;
      models?: Array<{ id?: unknown }>;
    };
    const rows = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : [];
    const ids = rows.map((row) => (typeof row.id === "string" ? row.id : "")).filter(Boolean);
    return ids.length > 0 ? ids : input.allowedModels;
  } catch {
    return input.allowedModels;
  }
}

async function readStatusFlag(fetchImpl: typeof fetch): Promise<{ ok: true } | { ok: false; reason: string }> {
  const url = statusPageUrl();
  if (!url) return { ok: true };
  try {
    const response = await fetchImpl(url, { method: "GET", headers: { Accept: "application/json" } });
    if (!response.ok) return { ok: false, reason: `Provider status page returned HTTP ${response.status}.` };
    const payload = (await response.json().catch(() => ({}))) as { status?: unknown; healthy?: unknown };
    if (payload.healthy === false) return { ok: false, reason: "Provider status flag is unhealthy." };
    if (typeof payload.status === "string" && /down|outage|major/i.test(payload.status)) {
      return { ok: false, reason: `Provider status page reported ${payload.status}.` };
    }
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "status probe failed";
    return { ok: false, reason: `Provider status probe failed: ${redactSecrets(message)}` };
  }
}

function modelAllowed(snapshot: HealthSnapshot, model: string, allowedModels: string[]): boolean {
  if (!allowedModels.includes(model) && allowedModels.length > 0) return false;
  if (snapshot.models.length === 0) return true;
  return snapshot.models.includes(model) || snapshot.models.some((id) => id.endsWith(`/${model}`));
}

function store(
  provider: string,
  fingerprint: string,
  input: { healthy: boolean; reason: string; models: string[]; now: number; ttl: number; dryRun: boolean },
): HealthSnapshot {
  const snapshot: HealthSnapshot = {
    provider,
    fingerprint,
    healthy: input.healthy,
    reason: input.reason,
    models: input.models,
    checkedAt: input.now,
    expiresAt: input.now + input.ttl,
    dryRun: input.dryRun,
  };
  cache.set(`${provider}:${fingerprint}`, snapshot);
  return snapshot;
}
