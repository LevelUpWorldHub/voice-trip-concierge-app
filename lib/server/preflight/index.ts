import { appendAudit, getAuditLog, resetAuditLog, verifyAuditChain } from "@/lib/server/preflight/audit-log";
import { resetAlertState } from "@/lib/server/preflight/alert";
import { compressMessages, estimateTokens } from "@/lib/server/preflight/compression";
import { cheapModel } from "@/lib/server/preflight/config";
import { checkProviderHealth, resetHealthRegistry } from "@/lib/server/preflight/health-registry";
import {
  claimLedger,
  completeLedger,
  failLedger,
  resetRunLedger,
  resolveTaskId,
} from "@/lib/server/preflight/run-ledger";
import { evaluateBudget, inferTaskType, recordBudgetUsage, resetTokenBudget } from "@/lib/server/preflight/token-budget";
import type { CachedRouterResult, ChatMessage, PreflightResult, TaskType } from "@/lib/server/preflight/types";

export {
  callWithDelayRecognition,
  classifyFailure,
  DelayEscalationError,
} from "@/lib/server/preflight/delay-loop";
export { compressMessages, estimateTokens } from "@/lib/server/preflight/compression";
export { getAuditLog, verifyAuditChain } from "@/lib/server/preflight/audit-log";
export { getRecentAlerts } from "@/lib/server/preflight/alert";
export { preflightDryRun } from "@/lib/server/preflight/config";
export { resolveTaskId } from "@/lib/server/preflight/run-ledger";
export type { PreflightResult, TaskType } from "@/lib/server/preflight/types";

export function resetPreflightState(): void {
  resetAuditLog();
  resetAlertState();
  resetHealthRegistry();
  resetRunLedger();
  resetTokenBudget();
}

export async function beginPreflight(input: {
  request: Request;
  messages: ChatMessage[];
  model: string;
  allowedModels: string[];
  maxTokens: number;
  tools?: unknown;
  apiKey: string;
  upstreamBase: string;
  fetchImpl: typeof fetch;
  ipHash: string;
}): Promise<PreflightResult> {
  const taskType = inferTaskType(input.request.headers.get("x-task-type"), input.messages, input.maxTokens);
  const sessionId = (input.request.headers.get("x-session-id") || input.ipHash).slice(0, 64);
  const pipelineId = (input.request.headers.get("x-pipeline-id") || "voicetrip").slice(0, 64);
  const taskId = resolveTaskId({
    idempotencyKey: input.request.headers.get("idempotency-key"),
    explicitTaskId: input.request.headers.get("x-task-id"),
    model: input.model,
    messages: input.messages,
    tools: input.tools,
    maxTokens: input.maxTokens,
  });

  let claimed = false;
  for (let attempt = 0; attempt < 3 && !claimed; attempt += 1) {
    const ledger = claimLedger(taskId);
    switch (ledger.action) {
      case "replay":
        return { kind: "replay", taskId, cached: ledger.cached };
      case "wait": {
        const cached = await ledger.promise;
        if (cached) return { kind: "replay", taskId, cached };
        break;
      }
      case "proceed":
        claimed = true;
        break;
      default: {
        const exhaustive: never = ledger;
        throw new Error(`Unhandled ledger action: ${JSON.stringify(exhaustive)}`);
      }
    }
  }
  if (!claimed) {
    failLedger(taskId);
    return {
      kind: "halt",
      status: 503,
      message: "Preflight halted: could not claim the idempotent run ledger.",
      type: "preflight_failed",
      taskId,
    };
  }

  const compressed = compressMessages(input.messages, false);
  appendAudit({
    gate: "compression",
    decision: compressed.changed ? "compress" : "allow",
    reason: compressed.changed
      ? `Compressed prompt from ${compressed.originalTokens} to ${compressed.compressedTokens} tokens (${Math.round(compressed.savedRatio * 100)}% saved).`
      : "Prompt already compact; compression left decision-critical content unchanged.",
    taskId,
    details: {
      originalTokens: compressed.originalTokens,
      compressedTokens: compressed.compressedTokens,
      savedRatio: Number(compressed.savedRatio.toFixed(4)),
    },
  });

  let messages = compressed.messages;
  let estimatedPromptTokens = compressed.compressedTokens + estimateTokens({ maxTokens: input.maxTokens });
  const budget = evaluateBudget({
    sessionId,
    pipelineId,
    taskType,
    estimatedTokens: estimatedPromptTokens,
    model: input.model,
    taskId,
  });
  if (!budget.ok) {
    failLedger(taskId);
    return {
      kind: "halt",
      status: 429,
      message: budget.reason,
      type: "token_budget_exceeded",
      taskId,
    };
  }

  let model = budget.model;
  if (budget.approaching) {
    const aggressive = compressMessages(messages, true);
    messages = aggressive.messages;
    estimatedPromptTokens = aggressive.compressedTokens + estimateTokens({ maxTokens: input.maxTokens });
  }

  const health = await checkProviderHealth({
    provider: "xai",
    apiKey: input.apiKey,
    model,
    allowedModels: uniqueModels([...input.allowedModels, cheapModel(), model]),
    upstreamBase: input.upstreamBase,
    fetchImpl: input.fetchImpl,
    taskId,
  });
  if (!health.ok) {
    failLedger(taskId);
    return {
      kind: "halt",
      status: 503,
      message: `Preflight halted: ${health.reason}`,
      type: "preflight_failed",
      taskId,
    };
  }

  model = health.model;
  appendAudit({
    gate: "preflight",
    decision: "allow",
    reason: "All preflight gates passed; upstream call may start.",
    taskId,
    details: {
      sessionId,
      pipelineId,
      taskType,
      model,
      fallbackUsed: health.fallbackUsed,
      dryRun: health.snapshot.dryRun,
    },
  });

  return {
    kind: "proceed",
    taskId,
    sessionId,
    pipelineId,
    taskType,
    model,
    messages,
    upstreamBase: health.upstreamBase,
    apiKey: health.apiKey,
    estimatedPromptTokens,
    originalPromptTokens: compressed.originalTokens,
    compressed: compressed.changed,
    downgraded: model !== input.model,
  };
}

export function finishPreflightSuccess(input: {
  taskId: string;
  sessionId: string;
  pipelineId: string;
  taskType: TaskType;
  tokens: number;
  cached: CachedRouterResult;
}): void {
  recordBudgetUsage({
    sessionId: input.sessionId,
    pipelineId: input.pipelineId,
    taskType: input.taskType,
    tokens: input.tokens,
  });
  completeLedger(input.taskId, input.cached);
}

export function finishPreflightFailure(taskId: string): void {
  failLedger(taskId);
}

function uniqueModels(models: string[]): string[] {
  return [...new Set(models.filter(Boolean))];
}

export function auditLogSnapshot() {
  return { entries: getAuditLog(), chain: verifyAuditChain() };
}
