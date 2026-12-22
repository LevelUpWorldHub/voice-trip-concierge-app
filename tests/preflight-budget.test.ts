import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAuditLog, getAuditLog } from "@/lib/server/preflight/audit-log";
import { evaluateBudget, inferTaskType, recordBudgetUsage, resetTokenBudget } from "@/lib/server/preflight/token-budget";

const ORIGINAL_ENV = { ...process.env };

describe("token budget guard", () => {
  beforeEach(() => {
    resetTokenBudget();
    resetAuditLog();
    process.env.PREFLIGHT_SESSION_CAP_GENERATION = "100";
    process.env.PREFLIGHT_PIPELINE_CAP_GENERATION = "1000";
    process.env.PREFLIGHT_BUDGET_APPROACH_RATIO = "0.8";
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    resetTokenBudget();
    vi.restoreAllMocks();
  });

  it("infers probe, generation, and research task types", () => {
    expect(inferTaskType("probe", [{ role: "user", content: "hi" }], 600)).toBe("probe");
    expect(inferTaskType(null, [{ role: "user", content: "hi" }], 32)).toBe("probe");
    expect(inferTaskType(null, [{ role: "user", content: "Plan a day in Seattle" }], 600)).toBe("generation");
    expect(inferTaskType("research", [], 600)).toBe("research");
  });

  it("downgrades to the cheap model when a session approaches its cap", () => {
    recordBudgetUsage({ sessionId: "s1", pipelineId: "voicetrip", taskType: "generation", tokens: 70 });
    const result = evaluateBudget({
      sessionId: "s1",
      pipelineId: "voicetrip",
      taskType: "generation",
      estimatedTokens: 15,
      model: "grok-3",
      taskId: "budget-1",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.approaching).toBe(true);
      expect(result.model).toBe("grok-3-mini-fast");
    }
    expect(getAuditLog().some((entry) => entry.decision === "downgrade")).toBe(true);
  });

  it("halts with a logged reason when the hard cap is already hit", () => {
    recordBudgetUsage({ sessionId: "s2", pipelineId: "voicetrip", taskType: "generation", tokens: 100 });
    const result = evaluateBudget({
      sessionId: "s2",
      pipelineId: "voicetrip",
      taskType: "generation",
      estimatedTokens: 10,
      model: "grok-3-mini-fast",
      taskId: "budget-2",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/hit the generation cap/);
    expect(getAuditLog().some((entry) => entry.decision === "halt" && /generation cap/.test(entry.reason))).toBe(true);
  });
});
