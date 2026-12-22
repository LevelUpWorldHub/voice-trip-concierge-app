import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAlertState } from "@/lib/server/preflight/alert";
import { resetAuditLog, getAuditLog } from "@/lib/server/preflight/audit-log";
import { callWithDelayRecognition, classifyFailure, DelayEscalationError } from "@/lib/server/preflight/delay-loop";

const ORIGINAL_ENV = { ...process.env };

describe("delay recognition loop", () => {
  beforeEach(() => {
    resetAuditLog();
    resetAlertState();
    process.env.PREFLIGHT_DRY_RUN = "true";
    process.env.PREFLIGHT_HEARTBEAT_MS = "40";
    process.env.PREFLIGHT_SLOW_MS = "10";
    process.env.PREFLIGHT_DELAY_RETRIES = "2";
    process.env.PREFLIGHT_RETRY_BACKOFF_MS = "0,0";
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it("classifies timeout, slow, and dead failures", () => {
    expect(classifyFailure(new Error("timeout"), 90, 90)).toBe("stuck");
    expect(classifyFailure(Object.assign(new Error("aborted"), { name: "TimeoutError" }), 90, 90)).toBe("stuck");
    expect(classifyFailure(new Error("fetch failed"), 5, 90)).toBe("dead");
    expect(classifyFailure(new Error("fetch failed"), 20, 90)).toBe("slow");
  });

  it("retries a dead call and then succeeds", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const result = await callWithDelayRecognition({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      url: "https://api.x.ai/v1/chat/completions",
      init: { method: "POST", body: JSON.stringify({ model: "grok-3-mini-fast" }) },
      model: "grok-3-mini-fast",
      taskId: "delay-1",
      sleep: async () => undefined,
    });
    expect(result.response.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("escalates with a one-line diagnosis after retries and backup fail", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("fetch failed");
    });
    await expect(
      callWithDelayRecognition({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        url: "https://api.x.ai/v1/chat/completions",
        init: { method: "POST", body: JSON.stringify({ model: "grok-3" }) },
        model: "grok-3",
        backupModel: "grok-3-mini-fast",
        taskId: "delay-2",
        sleep: async () => undefined,
      }),
    ).rejects.toBeInstanceOf(DelayEscalationError);
    expect(getAuditLog().some((entry) => entry.decision === "escalate")).toBe(true);
    expect(getAuditLog().some((entry) => entry.decision === "reroute")).toBe(true);
  });
});
