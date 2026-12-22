import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAuditLog } from "@/lib/server/preflight/audit-log";
import {
  claimLedger,
  completeLedger,
  failLedger,
  resetRunLedger,
  resolveTaskId,
} from "@/lib/server/preflight/run-ledger";

describe("idempotent run ledger", () => {
  beforeEach(() => {
    resetRunLedger();
    resetAuditLog();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(() => {
    resetRunLedger();
    vi.restoreAllMocks();
  });

  it("honors Idempotency-Key and otherwise hashes the request", () => {
    const hashed = resolveTaskId({
      model: "grok-3-mini-fast",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 12,
    });
    const again = resolveTaskId({
      model: "grok-3-mini-fast",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 12,
    });
    expect(hashed).toBe(again);
    expect(resolveTaskId({ idempotencyKey: "client-key-1", model: "x", messages: [], maxTokens: 1 })).toBe("client-key-1");
  });

  it("replays a completed task instead of dispatching a duplicate", () => {
    const first = claimLedger("task-a");
    expect(first.action).toBe("proceed");
    completeLedger("task-a", { status: 200, body: { ok: true }, headers: {} });
    const second = claimLedger("task-a");
    expect(second.action).toBe("replay");
    if (second.action === "replay") expect(second.cached.body).toEqual({ ok: true });
  });

  it("lets a waiter resume the in-flight result", async () => {
    expect(claimLedger("task-b").action).toBe("proceed");
    const waiting = claimLedger("task-b");
    expect(waiting.action).toBe("wait");
    completeLedger("task-b", { status: 200, body: { resumed: true }, headers: {} });
    if (waiting.action === "wait") {
      await expect(waiting.promise).resolves.toEqual({ status: 200, body: { resumed: true }, headers: {} });
    }
  });

  it("allows a retry after a failed run", () => {
    expect(claimLedger("task-c").action).toBe("proceed");
    failLedger("task-c");
    expect(claimLedger("task-c").action).toBe("proceed");
  });
});
