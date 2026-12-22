import { createHash } from "node:crypto";
import { appendAudit } from "@/lib/server/preflight/audit-log";
import { ledgerTtlMs } from "@/lib/server/preflight/config";
import type { CachedRouterResult, ChatMessage, LedgerStatus } from "@/lib/server/preflight/types";

type LedgerEntry = {
  taskId: string;
  status: LedgerStatus;
  createdAt: number;
  updatedAt: number;
  cached?: CachedRouterResult;
  waiters: Array<(result: CachedRouterResult | null) => void>;
};

const ledger = new Map<string, LedgerEntry>();

export function resetRunLedger(): void {
  for (const entry of ledger.values()) {
    for (const waiter of entry.waiters) waiter(null);
  }
  ledger.clear();
}

export function resolveTaskId(input: {
  idempotencyKey?: string | null;
  explicitTaskId?: string | null;
  model: string;
  messages: ChatMessage[];
  tools?: unknown;
  maxTokens: number;
}): string {
  const explicit = (input.idempotencyKey || input.explicitTaskId || "").trim();
  if (explicit) return explicit.slice(0, 128);
  return createHash("sha256")
    .update(
      JSON.stringify({
        model: input.model,
        messages: input.messages,
        tools: input.tools ?? null,
        maxTokens: input.maxTokens,
      }),
    )
    .digest("hex");
}

export function claimLedger(taskId: string):
  | { action: "proceed" }
  | { action: "replay"; cached: CachedRouterResult }
  | { action: "wait"; promise: Promise<CachedRouterResult | null> } {
  pruneExpired();
  const existing = ledger.get(taskId);
  if (!existing || existing.status === "failed") {
    markLedgerInFlight(taskId);
    appendAudit({
      gate: "ledger",
      decision: "allow",
      reason: existing?.status === "failed" ? "Previous run failed; allowing a fresh dispatch." : "No ledger entry; dispatching a new run.",
      taskId,
    });
    return { action: "proceed" };
  }
  if (existing.status === "completed" && existing.cached) {
    appendAudit({
      gate: "ledger",
      decision: "replay",
      reason: "Task already completed; replaying the cached result instead of duplicating work.",
      taskId,
    });
    return { action: "replay", cached: existing.cached };
  }
  appendAudit({
    gate: "ledger",
    decision: "resume",
    reason: "Task is already in flight; waiting for the original run instead of dispatching a duplicate.",
    taskId,
  });
  const promise = new Promise<CachedRouterResult | null>((resolve) => {
    existing.waiters.push(resolve);
  });
  return { action: "wait", promise };
}

export function markLedgerInFlight(taskId: string): void {
  const now = Date.now();
  ledger.set(taskId, {
    taskId,
    status: "in_flight",
    createdAt: now,
    updatedAt: now,
    waiters: [],
  });
}

export function completeLedger(taskId: string, cached: CachedRouterResult): void {
  const entry = ledger.get(taskId);
  const waiters = entry?.waiters ?? [];
  ledger.set(taskId, {
    taskId,
    status: "completed",
    createdAt: entry?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    cached,
    waiters: [],
  });
  for (const waiter of waiters) waiter(cached);
}

export function failLedger(taskId: string): void {
  const entry = ledger.get(taskId);
  const waiters = entry?.waiters ?? [];
  ledger.set(taskId, {
    taskId,
    status: "failed",
    createdAt: entry?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    waiters: [],
  });
  for (const waiter of waiters) waiter(null);
}

function pruneExpired(): void {
  const ttl = ledgerTtlMs();
  const now = Date.now();
  for (const [taskId, entry] of ledger) {
    if (entry.status === "in_flight") continue;
    if (now - entry.updatedAt > ttl) ledger.delete(taskId);
  }
}
