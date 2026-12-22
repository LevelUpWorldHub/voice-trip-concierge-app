import { createHash } from "node:crypto";
import { redactSecrets, redactValue } from "@/lib/server/preflight/redact";
import type { AuditEntry, GateDecision, GateName } from "@/lib/server/preflight/types";

const GENESIS = "0".repeat(64);
const MAX_ENTRIES = 500;

const entries: AuditEntry[] = [];

export function resetAuditLog(): void {
  entries.length = 0;
}

export function getAuditLog(): AuditEntry[] {
  return entries.map((entry) => ({ ...entry, details: entry.details ? { ...entry.details } : undefined }));
}

export function appendAudit(input: {
  gate: GateName;
  decision: GateDecision;
  reason: string;
  taskId?: string;
  details?: Record<string, unknown>;
}): AuditEntry {
  const prevHash = entries.at(-1)?.hash ?? GENESIS;
  const seq = entries.length + 1;
  const ts = new Date().toISOString();
  const reason = redactSecrets(input.reason);
  const details = input.details ? (redactValue(input.details) as Record<string, unknown>) : undefined;
  const unsigned = {
    seq,
    ts,
    gate: input.gate,
    decision: input.decision,
    reason,
    taskId: input.taskId,
    details,
    prevHash,
  };
  const hash = hashEntry(unsigned);
  const entry: AuditEntry = { ...unsigned, hash };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.shift();
  console.info(
    JSON.stringify({
      event: "preflight_audit",
      seq: entry.seq,
      gate: entry.gate,
      decision: entry.decision,
      reason: entry.reason,
      task_id: entry.taskId,
      hash: entry.hash,
      prev_hash: entry.prevHash,
    }),
  );
  return entry;
}

export function verifyAuditChain(log: AuditEntry[] = entries): { ok: true } | { ok: false; reason: string } {
  let prevHash = GENESIS;
  for (let index = 0; index < log.length; index += 1) {
    const entry = log[index]!;
    if (entry.prevHash !== prevHash) {
      return { ok: false, reason: `Broken prevHash at seq ${entry.seq}` };
    }
    const expectedSeq = (log[0]?.seq ?? 1) + index;
    if (entry.seq !== expectedSeq && log[0]?.seq === 1) {
      return { ok: false, reason: `Unexpected seq ${entry.seq}` };
    }
    const unsigned = {
      seq: entry.seq,
      ts: entry.ts,
      gate: entry.gate,
      decision: entry.decision,
      reason: entry.reason,
      taskId: entry.taskId,
      details: entry.details,
      prevHash: entry.prevHash,
    };
    if (hashEntry(unsigned) !== entry.hash) {
      return { ok: false, reason: `Hash mismatch at seq ${entry.seq}` };
    }
    prevHash = entry.hash;
  }
  return { ok: true };
}

function hashEntry(unsigned: Omit<AuditEntry, "hash">): string {
  return createHash("sha256").update(canonicalJson(unsigned)).digest("hex");
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const nested = (value as Record<string, unknown>)[key];
      if (nested !== undefined) sorted[key] = sortValue(nested);
    }
    return sorted;
  }
  return value;
}
