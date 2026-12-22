import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendAudit, getAuditLog, resetAuditLog, verifyAuditChain } from "@/lib/server/preflight/audit-log";
import { redactSecrets } from "@/lib/server/preflight/redact";

const ORIGINAL_ENV = { ...process.env };

describe("hash-chained audit log", () => {
  beforeEach(() => {
    resetAuditLog();
    process.env.XAI_API_KEY = "xai-super-secret-key-value";
    process.env.AGENT_ROUTER_API_KEY = "server-secret-key";
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    resetAuditLog();
    vi.restoreAllMocks();
  });

  it("chains SHA-256 hashes and verifies an intact log", () => {
    appendAudit({ gate: "health", decision: "allow", reason: "probe ok", taskId: "task-1" });
    appendAudit({ gate: "budget", decision: "downgrade", reason: "approaching cap", taskId: "task-1" });
    const log = getAuditLog();
    expect(log).toHaveLength(2);
    expect(log[0]?.prevHash).toBe("0".repeat(64));
    expect(log[1]?.prevHash).toBe(log[0]?.hash);
    expect(verifyAuditChain(log)).toEqual({ ok: true });
  });

  it("detects tampering", () => {
    appendAudit({ gate: "ledger", decision: "replay", reason: "cached", taskId: "task-2" });
    const log = getAuditLog();
    log[0]!.reason = "tampered";
    expect(verifyAuditChain(log).ok).toBe(false);
  });

  it("never records API keys or bearer tokens", () => {
    appendAudit({
      gate: "health",
      decision: "halt",
      reason: "Authorization Bearer xai-super-secret-key-value failed for server-secret-key",
      details: { apiKey: "xai-super-secret-key-value", authorization: "Bearer server-secret-key" },
    });
    const serialized = JSON.stringify(getAuditLog());
    expect(serialized).not.toMatch(/xai-super-secret-key-value/);
    expect(serialized).not.toMatch(/server-secret-key/);
    expect(serialized).toMatch(/\[REDACTED\]/);
    expect(redactSecrets("Bearer abc.def")).toBe("[REDACTED]");
  });
});
