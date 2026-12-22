import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPTIONS, POST } from "@/app/api/agent-router/v1/chat/completions/route";
import { resetAgentRouterState } from "@/lib/server/agent-router";

const ORIGINAL_ENV = { ...process.env };

function jsonRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/agent-router/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.10", ...headers },
    body: JSON.stringify(body),
  });
}

describe("publisher-funded agent router", () => {
  beforeEach(() => {
    resetAgentRouterState();
    process.env.AGENT_ROUTER_API_KEY = "server-secret";
    delete process.env.XAI_API_KEY;
    delete process.env.AGENT_ROUTER_MODEL;
    delete process.env.AGENT_ROUTER_ALLOWED_MODELS;
    delete process.env.AGENT_ROUTER_MAX_TOKENS;
    delete process.env.AGENT_ROUTER_RPM_PER_IP;
    delete process.env.AGENT_ROUTER_RPD_PER_IP;
    delete process.env.AGENT_ROUTER_DAILY_TOKEN_CAP;
    delete process.env.AGENT_ROUTER_DAILY_USD_CAP;
    process.env.PREFLIGHT_DRY_RUN = "true";
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    resetAgentRouterState();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("fails closed with 503 when the publisher key is missing", async () => {
    delete process.env.AGENT_ROUTER_API_KEY;
    delete process.env.XAI_API_KEY;
    const fetchImpl = vi.fn();
    vi.stubGlobal("fetch", fetchImpl);
    const response = await POST(jsonRequest({ messages: [{ role: "user", content: "hi" }] }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: { message: "Publisher-funded router not configured", type: "router_unavailable" },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("proxies a valid request, returns an OpenAI-shaped body, and logs token usage", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async () =>
      Response.json({
        id: "chatcmpl-test",
        choices: [{ message: { role: "assistant", content: "Hello from the router." } }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }),
    );
    vi.stubGlobal("fetch", fetchImpl);

    const response = await POST(
      jsonRequest({
        model: "default",
        messages: [{ role: "system", content: "You are the front desk." }, { role: "user", content: "hi" }],
        max_tokens: 900,
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("X-Agent-Router-Tokens")).toBe("18");
    expect(response.headers.get("X-Agent-Router-Budget-Remaining-Usd")).toBeTruthy();
    const payload = await response.json();
    expect(payload.choices[0].message.content).toBe("Hello from the router.");

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const sent = JSON.parse(String(init.body));
    expect(sent.model).toBe("grok-3-mini-fast");
    expect(sent.max_tokens).toBe(600);
    expect(sent.stream).toBe(false);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer server-secret");

    const logged = info.mock.calls.map((call) => JSON.parse(String(call[0])));
    const usageLog = logged.find((entry) => entry.event === "agent_router_usage");
    expect(usageLog).toMatchObject({
      event: "agent_router_usage",
      prompt_tokens: 11,
      completion_tokens: 7,
      total_tokens: 18,
    });
    expect(usageLog.estimated_usd).toBeGreaterThan(0);
    expect(JSON.stringify(logged)).not.toMatch(/server-secret/);
  });

  it("returns 429 when the per-IP rate limit is exceeded", async () => {
    process.env.AGENT_ROUTER_RPM_PER_IP = "1";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      ),
    );
    const first = await POST(jsonRequest({ messages: [{ role: "user", content: "one" }] }));
    expect(first.status).toBe(200);
    const second = await POST(jsonRequest({ messages: [{ role: "user", content: "two" }] }));
    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBeTruthy();
    const payload = await second.json();
    expect(payload.error.type).toBe("rate_limited");
  });

  it("fails closed with 429 when the daily token or USD cap is exhausted", async () => {
    process.env.AGENT_ROUTER_DAILY_TOKEN_CAP = "10";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
        }),
      ),
    );
    const first = await POST(jsonRequest({ messages: [{ role: "user", content: "one" }] }));
    expect(first.status).toBe(200);
    const second = await POST(jsonRequest({ messages: [{ role: "user", content: "two" }] }));
    expect(second.status).toBe(429);
    expect(await second.json()).toEqual({
      error: { message: "Daily publisher-funded budget exhausted; please configure BYOK.", type: "budget_exceeded" },
    });
  });

  it("clamps unknown models and oversized max_tokens", async () => {
    process.env.AGENT_ROUTER_ALLOWED_MODELS = "grok-3-mini-fast,grok-3-mini";
    const fetchImpl = vi.fn(async () =>
      Response.json({
        choices: [{ message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
      }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    await POST(jsonRequest({ model: "not-allowed", max_tokens: 4000, messages: [{ role: "user", content: "hi" }] }));
    const sent = JSON.parse(String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(sent.model).toBe("grok-3-mini-fast");
    expect(sent.max_tokens).toBe(600);

    await POST(jsonRequest({ model: "grok-3-mini", max_tokens: 12, messages: [{ role: "user", content: "hi" }] }));
    const allowed = JSON.parse(String((fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(allowed.model).toBe("grok-3-mini");
    expect(allowed.max_tokens).toBe(12);
  });

  it("answers CORS preflight with 204 and a wildcard origin", async () => {
    const response = await OPTIONS();
    expect([200, 204]).toContain(response.status);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Allow-Methods")).toMatch(/POST/);
    expect(response.headers.get("Access-Control-Allow-Headers")).toMatch(/Authorization/);
  });
});
