import { emitAlert } from "@/lib/server/preflight/alert";
import { appendAudit } from "@/lib/server/preflight/audit-log";
import {
  cheapModel,
  heartbeatTimeoutMs,
  maxDelayRetries,
  retryBackoffMs,
  slowThresholdMs,
} from "@/lib/server/preflight/config";
import { redactSecrets } from "@/lib/server/preflight/redact";
import type { DelayClass } from "@/lib/server/preflight/types";

export type DelayCallResult = {
  response: Response;
  classification: DelayClass;
  attempts: number;
  model: string;
  diagnosis: string;
};

export async function callWithDelayRecognition(input: {
  fetchImpl: typeof fetch;
  url: string;
  init: RequestInit;
  model: string;
  backupModel?: string;
  taskId: string;
  sleep?: (ms: number) => Promise<void>;
}): Promise<DelayCallResult> {
  const timeoutMs = heartbeatTimeoutMs();
  const retries = maxDelayRetries();
  const backoff = retryBackoffMs();
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let model = input.model;
  let lastClass: DelayClass = "dead";
  let lastError = "upstream call failed";
  let attempts = 0;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    attempts = attempt;
    const started = Date.now();
    try {
      const response = await input.fetchImpl(input.url, {
        ...input.init,
        body: rewriteModel(input.init.body, model),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latency = Date.now() - started;
      const classification: DelayClass = latency >= slowThresholdMs() ? "slow" : "ok";
      if (classification === "slow") {
        appendAudit({
          gate: "delay",
          decision: "allow",
          reason: `Downstream completed slowly in ${latency}ms.`,
          taskId: input.taskId,
          details: { classification, latency, attempt, model },
        });
      } else {
        appendAudit({
          gate: "delay",
          decision: "allow",
          reason: `Downstream heartbeat ok in ${latency}ms.`,
          taskId: input.taskId,
          details: { classification, latency, attempt, model },
        });
      }
      return {
        response,
        classification,
        attempts,
        model,
        diagnosis: classification === "slow" ? `slow:${latency}ms` : `ok:${latency}ms`,
      };
    } catch (error) {
      const latency = Date.now() - started;
      lastClass = classifyFailure(error, latency, timeoutMs);
      lastError = error instanceof Error ? error.message : "request failed";
      appendAudit({
        gate: "delay",
        decision: attempt < retries ? "retry" : "escalate",
        reason: `Downstream classified ${lastClass} on attempt ${attempt}: ${redactSecrets(lastError)}`,
        taskId: input.taskId,
        details: { classification: lastClass, latency, attempt, model },
      });
      if (attempt < retries) await sleep(backoff[attempt - 1] ?? backoff[backoff.length - 1] ?? 0);
    }
  }

  const backup = input.backupModel || cheapModel();
  if (model !== backup) {
    appendAudit({
      gate: "delay",
      decision: "reroute",
      reason: `Rerouting from ${model} to backup model ${backup} after ${lastClass} stall.`,
      taskId: input.taskId,
      details: { classification: lastClass, from: model, to: backup },
    });
    model = backup;
    attempts += 1;
    const started = Date.now();
    try {
      const response = await input.fetchImpl(input.url, {
        ...input.init,
        body: rewriteModel(input.init.body, model),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return {
        response,
        classification: Date.now() - started >= slowThresholdMs() ? "slow" : "ok",
        attempts,
        model,
        diagnosis: `reroute:${backup}`,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "backup failed";
      lastClass = classifyFailure(error, Date.now() - started, timeoutMs);
    }
  }

  const diagnosis = `${lastClass} after ${attempts} attempts: ${redactSecrets(lastError)}`;
  appendAudit({
    gate: "delay",
    decision: "escalate",
    reason: diagnosis,
    taskId: input.taskId,
    details: { classification: lastClass, attempts, model },
  });
  await emitAlert(
    {
      title: "Downstream agent stalled",
      diagnosis,
      taskId: input.taskId,
      gate: "delay",
    },
    input.fetchImpl,
  );
  throw new DelayEscalationError(diagnosis, lastClass);
}

export class DelayEscalationError extends Error {
  readonly classification: DelayClass;

  constructor(message: string, classification: DelayClass) {
    super(message);
    this.name = "DelayEscalationError";
    this.classification = classification;
  }
}

export function classifyFailure(error: unknown, latencyMs: number, timeoutMs: number): DelayClass {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  const name = error instanceof Error ? error.name.toLowerCase() : "";
  if (name.includes("timeout") || message.includes("timeout") || message.includes("aborted") || latencyMs >= timeoutMs) {
    return "stuck";
  }
  if (latencyMs >= slowThresholdMs()) return "slow";
  return "dead";
}

function rewriteModel(body: BodyInit | null | undefined, model: string): BodyInit | null | undefined {
  if (typeof body !== "string") return body;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    parsed.model = model;
    return JSON.stringify(parsed);
  } catch {
    return body;
  }
}
