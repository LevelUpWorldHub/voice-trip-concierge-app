import { describe, expect, it, vi } from "vitest";
import { createOpenAICompatibleLlm } from "../public/runtime/llm.js";

describe("OpenAI-compatible runtime client", () => {
  it("sends the active agent instructions and keeps a visitor key on the chosen router", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        choices: [{ message: { role: "assistant", content: "done" } }],
      }),
    );
    const complete = createOpenAICompatibleLlm({
      baseUrl: "https://visitor.example/v1",
      apiKey: "visitor-secret",
      model: "visitor-model",
      fetchImpl,
    });
    await complete({
      agent: { instructions: "You are the front desk of Voice Trip Concierge." },
      messages: [{ role: "user", content: "Plan Seattle" }],
      tools: [{ name: "website_plan_trip", description: "Plan", parameters: { type: "object", properties: {} } }],
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://visitor.example/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer visitor-secret");
    const body = JSON.parse(String(init.body));
    expect(body.messages[0]).toEqual({
      role: "system",
      content: "You are the front desk of Voice Trip Concierge.",
    });
    expect(body.tools[0].function.name).toBe("website_plan_trip");
  });

  it("omits Authorization on the publisher-funded router", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        choices: [{ message: { role: "assistant", content: "done" } }],
      }),
    );
    const complete = createOpenAICompatibleLlm({
      baseUrl: "/api/agent-router/v1",
      model: "default",
      fetchImpl,
    });
    await complete({
      agent: { instructions: "Never invent places." },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });
});
