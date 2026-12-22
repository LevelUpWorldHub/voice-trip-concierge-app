import { appendAudit } from "@/lib/server/preflight/audit-log";
import {
  budgetApproachRatio,
  cheapModel,
  pipelineCap,
  sessionCap,
} from "@/lib/server/preflight/config";
import type { TaskType } from "@/lib/server/preflight/types";

type UsageBucket = {
  probe: number;
  generation: number;
  research: number;
};

const sessions = new Map<string, UsageBucket>();
const pipelines = new Map<string, UsageBucket>();

export function resetTokenBudget(): void {
  sessions.clear();
  pipelines.clear();
}

export function inferTaskType(headerValue: string | null, messages: unknown, maxTokens: number): TaskType {
  const raw = (headerValue ?? "").trim().toLowerCase();
  if (raw === "probe" || raw === "generation" || raw === "research") return raw;
  const serialized = JSON.stringify(messages ?? "");
  if (serialized.length < 400 && maxTokens <= 64) return "probe";
  if (serialized.length > 6_000 || /research|investigate|compare sources/i.test(serialized)) return "research";
  return "generation";
}

export function readBudgetUsage(sessionId: string, pipelineId: string, taskType: TaskType): {
  sessionUsed: number;
  pipelineUsed: number;
  sessionCap: number;
  pipelineCap: number;
} {
  return {
    sessionUsed: bucketTotal(sessions.get(sessionId), taskType),
    pipelineUsed: bucketTotal(pipelines.get(pipelineId), taskType),
    sessionCap: sessionCap(taskType),
    pipelineCap: pipelineCap(taskType),
  };
}

export function evaluateBudget(input: {
  sessionId: string;
  pipelineId: string;
  taskType: TaskType;
  estimatedTokens: number;
  model: string;
  taskId: string;
}):
  | { ok: true; model: string; approaching: boolean; reason: string }
  | { ok: false; reason: string } {
  const usage = readBudgetUsage(input.sessionId, input.pipelineId, input.taskType);
  const sessionHit = usage.sessionUsed >= usage.sessionCap;
  const pipelineHit = usage.pipelineUsed >= usage.pipelineCap;
  if (sessionHit || pipelineHit) {
    const reason = sessionHit
      ? `Session ${input.sessionId} hit the ${input.taskType} cap (${usage.sessionUsed}/${usage.sessionCap}).`
      : `Pipeline ${input.pipelineId} hit the ${input.taskType} cap (${usage.pipelineUsed}/${usage.pipelineCap}).`;
    appendAudit({
      gate: "budget",
      decision: "halt",
      reason,
      taskId: input.taskId,
      details: usage,
    });
    return { ok: false, reason };
  }

  const sessionApproach = usage.sessionUsed + input.estimatedTokens >= usage.sessionCap * budgetApproachRatio();
  const pipelineApproach = usage.pipelineUsed + input.estimatedTokens >= usage.pipelineCap * budgetApproachRatio();
  const approaching = sessionApproach || pipelineApproach;
  let model = input.model;
  let reason = `Budget ok for ${input.taskType}: session ${usage.sessionUsed}/${usage.sessionCap}, pipeline ${usage.pipelineUsed}/${usage.pipelineCap}.`;

  if (approaching) {
    const cheaper = cheapModel();
    if (model !== cheaper) {
      model = cheaper;
      reason = `Approaching ${input.taskType} cap; downgraded ${input.model} to ${cheaper}. Session ${usage.sessionUsed}+${input.estimatedTokens}/${usage.sessionCap}.`;
      appendAudit({
        gate: "budget",
        decision: "downgrade",
        reason,
        taskId: input.taskId,
        details: { ...usage, estimatedTokens: input.estimatedTokens, from: input.model, to: cheaper },
      });
    } else {
      reason = `Approaching ${input.taskType} cap; already on cheap model ${cheaper}. Summarize context instead of sending raw history.`;
      appendAudit({
        gate: "budget",
        decision: "compress",
        reason,
        taskId: input.taskId,
        details: { ...usage, estimatedTokens: input.estimatedTokens },
      });
    }
  } else {
    appendAudit({
      gate: "budget",
      decision: "allow",
      reason,
      taskId: input.taskId,
      details: { ...usage, estimatedTokens: input.estimatedTokens },
    });
  }

  return { ok: true, model, approaching, reason };
}

export function recordBudgetUsage(input: {
  sessionId: string;
  pipelineId: string;
  taskType: TaskType;
  tokens: number;
}): void {
  addUsage(sessions, input.sessionId, input.taskType, input.tokens);
  addUsage(pipelines, input.pipelineId, input.taskType, input.tokens);
}

function addUsage(store: Map<string, UsageBucket>, key: string, taskType: TaskType, tokens: number): void {
  const bucket = store.get(key) ?? { probe: 0, generation: 0, research: 0 };
  switch (taskType) {
    case "probe":
      bucket.probe += tokens;
      break;
    case "generation":
      bucket.generation += tokens;
      break;
    case "research":
      bucket.research += tokens;
      break;
    default: {
      const exhaustive: never = taskType;
      throw new Error(`Unhandled task type: ${exhaustive}`);
    }
  }
  store.set(key, bucket);
}

function bucketTotal(bucket: UsageBucket | undefined, taskType: TaskType): number {
  if (!bucket) return 0;
  switch (taskType) {
    case "probe":
      return bucket.probe;
    case "generation":
      return bucket.generation;
    case "research":
      return bucket.research;
    default: {
      const exhaustive: never = taskType;
      throw new Error(`Unhandled task type: ${exhaustive}`);
    }
  }
}
