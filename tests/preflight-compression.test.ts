import { describe, expect, it } from "vitest";
import { compressMessages, estimateTokens } from "@/lib/server/preflight/compression";

function verboseOperationalPrompt() {
  const boilerplate = [
    "As an AI language model I should follow the operator instructions carefully.",
    "Please note that this is an automated operational probe of the publisher-funded router.",
    "Thank you for your patience while the health registry finishes.",
  ].join("\n");
  const repeated =
    "Voice Trip Concierge front desk. Never invent places. Confirm writes. Keep Seattle as the labeled sample city.";
  const logs = Array.from({ length: 36 }, (_, index) => {
    const stamp = `2026-12-22T02:${String(index).padStart(2, "0")}:00Z`;
    return `${stamp} INFO heartbeat probe ok latency=12ms payload=${"router-metric-".repeat(8)}${index}`;
  }).join("\n");
  return [
    { role: "system", content: `${repeated}\n\n${repeated}\n\n${boilerplate}` },
    { role: "system", content: repeated },
    {
      role: "user",
      content: `${logs}\n\n${repeated}\n\n${repeated}\n\nShould we keep the 3pm ferry if rain starts after 2pm?`,
    },
  ];
}

describe("compression pass", () => {
  it("cuts 30-50%+ tokens on verbose operational prompts and keeps the decision question", () => {
    const original = verboseOperationalPrompt();
    const result = compressMessages(original);
    expect(result.savedRatio).toBeGreaterThanOrEqual(0.3);
    expect(result.compressedTokens).toBeLessThan(result.originalTokens);
    const joined = result.messages.map((message) => String(message.content ?? "")).join("\n");
    expect(joined).toMatch(/Should we keep the 3pm ferry if rain starts after 2pm\?/);
    expect(joined).toMatch(/Never invent places/);
    expect(joined).toMatch(/log summary/);
    expect(joined).not.toMatch(/As an AI language model/);
  });

  it("leaves a short unique chat unchanged", () => {
    const messages = [
      { role: "system", content: "You are the front desk." },
      { role: "user", content: "hi" },
    ];
    const result = compressMessages(messages);
    expect(result.messages).toEqual(messages);
    expect(result.changed).toBe(false);
    expect(estimateTokens(messages)).toBeGreaterThan(0);
  });

  it("preserves tool-call messages", () => {
    const messages = [
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "plan", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
    ];
    const result = compressMessages(messages);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]?.tool_calls).toBeTruthy();
  });
});
