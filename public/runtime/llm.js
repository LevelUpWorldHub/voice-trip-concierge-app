/**
 * OpenAI-compatible client. A visitor key, when present, is attached only to this router URL.
 */

export function createOpenAICompatibleLlm({ baseUrl, apiKey = "", model = "default", fetchImpl = fetch }) {
  const endpoint = `${String(baseUrl || "").replace(/\/$/, "")}/chat/completions`;
  return async function complete({ agent, messages, tools }) {
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: model || "default",
        stream: false,
        messages: [{ role: "system", content: agent.instructions }, ...messages.map(toMessage)],
        tools: tools.length ? tools.map(toTool) : undefined,
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = payload?.error?.message || payload?.error || `Router returned ${response.status}`;
      throw new Error(typeof message === "string" ? message : "Router request failed");
    }
    const choice = payload.choices?.[0]?.message || {};
    const toolCalls = (choice.tool_calls || []).map((call, index) => ({
      id: call.id || `call_${index}`,
      name: call.function?.name,
      arguments: parseArgs(call.function?.arguments),
    }));
    return { content: choice.content || "", toolCalls };
  };
}

function toMessage(message) {
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.tool_call_id || message.id,
      name: message.name,
      content: message.content || "",
    };
  }
  if (message.role === "assistant" && Array.isArray(message.toolCalls) && message.toolCalls.length) {
    return {
      role: "assistant",
      content: message.content || "",
      tool_calls: message.toolCalls.map((call, index) => ({
        id: call.id || `call_${index}`,
        type: "function",
        function: {
          name: call.name,
          arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments || {}),
        },
      })),
    };
  }
  return { role: message.role === "assistant" ? "assistant" : "user", content: message.content || "" };
}

function toTool(tool) {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters || { type: "object", properties: {} },
    },
  };
}

function parseArgs(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}
