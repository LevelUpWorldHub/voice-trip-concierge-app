import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAlertState } from "@/lib/server/preflight/alert";
import { resetAuditLog } from "@/lib/server/preflight/audit-log";
import { checkProviderHealth, resetHealthRegistry } from "@/lib/server/preflight/health-registry";

const ORIGINAL_ENV = { ...process.env };

describe("provider health registry", () => {
  beforeEach(() => {
    resetHealthRegistry();
    resetAuditLog();
    resetAlertState();
    process.env.PREFLIGHT_DRY_RUN = "false";
    process.env.PREFLIGHT_HEALTH_TTL_MS = "60000";
    delete process.env.PREFLIGHT_STATUS_URL;
    delete process.env.AGENT_ROUTER_FALLBACK_UPSTREAM_URL;
    delete process.env.AGENT_ROUTER_FALLBACK_API_KEY;
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    resetHealthRegistry();
    vi.restoreAllMocks();
  });

  it("accepts a valid key probe and caches the health flag", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).endsWith("/api-key")) {
        return Response.json({ api_key_blocked: false, api_key_disabled: false, team_blocked: false });
      }
      return Response.json({ data: [{ id: "grok-3-mini-fast" }] });
    });
    const first = await checkProviderHealth({
      provider: "xai",
      apiKey: "server-secret",
      model: "grok-3-mini-fast",
      allowedModels: ["grok-3-mini-fast"],
      upstreamBase: "https://api.x.ai/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      taskId: "health-1",
    });
    expect(first.ok).toBe(true);
    const callsAfterFirst = fetchImpl.mock.calls.length;
    const second = await checkProviderHealth({
      provider: "xai",
      apiKey: "server-secret",
      model: "grok-3-mini-fast",
      allowedModels: ["grok-3-mini-fast"],
      upstreamBase: "https://api.x.ai/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      taskId: "health-2",
    });
    expect(second.ok).toBe(true);
    expect(fetchImpl.mock.calls.length).toBe(callsAfterFirst);
  });

  it("halts when the key probe fails and does not treat the provider as healthy", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 401 }));
    const result = await checkProviderHealth({
      provider: "xai",
      apiKey: "bad-key-value",
      model: "grok-3-mini-fast",
      allowedModels: ["grok-3-mini-fast"],
      upstreamBase: "https://api.x.ai/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      taskId: "health-3",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/HTTP 401/);
  });

  it("falls back to an allowed in-scope model when the requested model is missing", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).endsWith("/api-key")) {
        return Response.json({ api_key_blocked: false, api_key_disabled: false, team_blocked: false });
      }
      return Response.json({ data: [{ id: "grok-3-mini-fast" }] });
    });
    const result = await checkProviderHealth({
      provider: "xai",
      apiKey: "server-secret",
      model: "grok-3",
      allowedModels: ["grok-3-mini-fast", "grok-3"],
      upstreamBase: "https://api.x.ai/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      taskId: "health-4",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model).toBe("grok-3-mini-fast");
      expect(result.fallbackUsed).toBe(true);
    }
  });

  it("skips the live probe in dry-run mode", async () => {
    process.env.PREFLIGHT_DRY_RUN = "true";
    const fetchImpl = vi.fn();
    const result = await checkProviderHealth({
      provider: "xai",
      apiKey: "server-secret",
      model: "grok-3-mini-fast",
      allowedModels: ["grok-3-mini-fast"],
      upstreamBase: "https://api.x.ai/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      taskId: "health-5",
    });
    expect(result.ok).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
