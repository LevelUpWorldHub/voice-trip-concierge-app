import { describe, expect, it, vi } from "vitest";
import { runCityPulse } from "@/lib/city-pulse";
import { extraAiEnabled, grokHealthRow, publisherRouterBaseUrl, runOnlyWhenExtraAiEnabled, selectBrowserRouter } from "@/lib/feature-flags";

describe("extra AI flag", () => {
  it("is on only for the exact string true", () => {
    expect(extraAiEnabled(undefined)).toBe(false);
    expect(extraAiEnabled("")).toBe(false);
    expect(extraAiEnabled("false")).toBe(false);
    expect(extraAiEnabled("TRUE")).toBe(false);
    expect(extraAiEnabled("true")).toBe(true);
  });

  it("does not call the guarded function when the flag is off", async () => {
    const call = vi.fn(async () => undefined);
    expect(await runOnlyWhenExtraAiEnabled(false, call)).toBe(false);
    expect(call).not.toHaveBeenCalled();
    expect(await runOnlyWhenExtraAiEnabled(true, call)).toBe(true);
    expect(call).toHaveBeenCalledOnce();
  });

  it("uses the publisher-funded router when the visitor has not saved a key", async () => {
    const publisher = vi.fn(() => "publisher");
    const compatible = vi.fn(() => "byok");
    const chosen = await selectBrowserRouter({
      hasKey: false,
      publisher,
      compatible,
    });
    expect(chosen).toBe("publisher");
    expect(publisher).toHaveBeenCalledOnce();
    expect(compatible).not.toHaveBeenCalled();
  });

  it("uses the visitor router only when a key is present", async () => {
    const compatible = vi.fn(() => "byok");
    const chosen = await selectBrowserRouter({
      hasKey: true,
      publisher: () => "publisher",
      compatible,
    });
    expect(chosen).toBe("byok");
    expect(compatible).toHaveBeenCalledOnce();
  });

  it("keeps the publisher router on the same origin for local and preview hosts", () => {
    expect(publisherRouterBaseUrl("https://voicetrip.tech/api/agent-router/v1", "localhost")).toBe("/api/agent-router/v1");
    expect(publisherRouterBaseUrl("https://voicetrip.tech/api/agent-router/v1", "voice-trip-concierge-app.vercel.app")).toBe(
      "/api/agent-router/v1",
    );
    expect(publisherRouterBaseUrl("https://voicetrip.tech/api/agent-router/v1", "voicetrip.tech")).toBe(
      "https://voicetrip.tech/api/agent-router/v1",
    );
  });

  it("omits the Grok health row when extra AI is off", () => {
    expect(grokHealthRow(false, "secret", "grok-4.7")).toBeNull();
    expect(grokHealthRow(true, undefined, undefined)?.status).toBe("off");
  });
});

describe("city pulse route", () => {
  it("does not call xAI when the flag is off, even if a key is present", async () => {
    const fetchImpl = vi.fn();
    const result = await runCityPulse({
      enabled: false,
      apiKey: "secret",
      body: { city: "Seattle" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.enabled).toBe(false);
    expect(result.reason).toMatch(/Firebase AI Logic/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not call xAI when the flag is on but the key is missing", async () => {
    const fetchImpl = vi.fn();
    const result = await runCityPulse({
      enabled: true,
      apiKey: "",
      body: { city: "Seattle" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.enabled).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("calls xAI only when the flag and the key are both set", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ output: [] }), { status: 200 }));
    const result = await runCityPulse({
      enabled: true,
      apiKey: "secret",
      body: { city: "Seattle" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe("https://api.x.ai/v1/responses");
    expect(result.enabled).toBe(true);
  });
});
