import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/agent-router/v1/chat/completions/route";
import { resetAgentRouterState } from "@/lib/server/agent-router";
import { getAuditLog, verifyAuditChain } from "@/lib/server/preflight";

const ORIGINAL_ENV = { ...process.env };

function jsonRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/agent-router/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.10", ...headers },
    body: JSON.stringify(body),
  });
}

describe("agent router preflight integration", () => {
  beforeEach(() => {
    resetAgentRouterState();
    process.env.AGENT_ROUTER_API_KEY = "server-secret";
    process.env.PREFLIGHT_DRY_RUN = "true";
    delete process.env.XAI_API_KEY;
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    resetAgentRouterState();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("replays a duplicate Idempotency-Key without a second upstream call", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        choices: [{ message: { role: "assistant", content: "once" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const body = { messages: [{ role: "user", content: "plan seattle" }] };
    const first = await POST(jsonRequest(body, { "Idempotency-Key": "dup-1" }));
    const second = await POST(jsonRequest(body, { "Idempotency-Key": "dup-1" }));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers.get("X-Preflight-Ledger")).toBe("replay");
    expect(await second.json()).toMatchObject({ choices: [{ message: { content: "once" } }] });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(verifyAuditChain(getAuditLog())).toEqual({ ok: true });
  });

  it("halts before the upstream call when live key probe fails", async () => {
    process.env.PREFLIGHT_DRY_RUN = "false";
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes("/chat/completions")) {
        throw new Error("doomed upstream request should not fire");
      }
      return new Response("invalid", { status: 401 });
    });
    vi.stubGlobal("fetch", fetchImpl);
    const response = await POST(jsonRequest({ messages: [{ role: "user", content: "hi" }] }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { type: "preflight_failed" } });
    expect(fetchImpl.mock.calls.every((call) => !String(call[0]).includes("/chat/completions"))).toBe(true);
  });

  it("compresses a verbose operational prompt before the upstream call", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        choices: [{ message: { role: "assistant", content: "keep the ferry" } }],
        usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
      }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const logs = Array.from({ length: 30 }, (_, index) => {
      return `2026-12-22T03:00:${String(index).padStart(2, "0")}Z INFO heartbeat ${"metric-line-".repeat(10)}${index}`;
    }).join("\n");
    const repeated = "Never invent places. Confirm writes before acting.";
    const response = await POST(
      jsonRequest({
        messages: [
          { role: "system", content: `${repeated}\n\n${repeated}` },
          { role: "user", content: `${logs}\n\nShould we keep the 3pm ferry?` },
        ],
      }),
    );
    expect(response.status).toBe(200);
    const sent = JSON.parse(String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    const sentText = JSON.stringify(sent.messages);
    expect(sentText).toMatch(/Should we keep the 3pm ferry\?/);
    expect(sentText).toMatch(/log summary/);
    expect(sentText.length).toBeLessThan(JSON.stringify(logs).length);
  });
});
