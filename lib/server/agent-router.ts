import { createHash, randomUUID } from "node:crypto";
import {
  beginPreflight,
  callWithDelayRecognition,
  DelayEscalationError,
  finishPreflightFailure,
  finishPreflightSuccess,
  resetPreflightState,
} from "@/lib/server/preflight";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Idempotency-Key, X-Task-Id, X-Task-Type, X-Session-Id, X-Pipeline-Id",
};

const MAX_BODY_BYTES = 64 * 1024;
const MAX_MESSAGES = 32;
const DEFAULT_MODEL = "grok-3-mini-fast";
const DEFAULT_UPSTREAM = "https://api.x.ai/v1";
const DEFAULT_MAX_TOKENS = 600;
const DEFAULT_RPM = 20;
const DEFAULT_RPD = 120;
const DEFAULT_DAILY_TOKENS = 250_000;
const DEFAULT_DAILY_USD = 2;
const DEFAULT_INPUT_COST = 0.3;
const DEFAULT_OUTPUT_COST = 0.5;

type ChatMessage = {
  role?: unknown;
  content?: unknown;
  name?: unknown;
  tool_call_id?: unknown;
  tool_calls?: unknown;
};

type ChatBody = {
  model?: unknown;
  messages?: unknown;
  tools?: unknown;
  tool_choice?: unknown;
  temperature?: unknown;
  max_tokens?: unknown;
  response_format?: unknown;
  stream?: unknown;
};

type Usage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

type RateBucket = {
  minute: number[];
  day: number[];
};

const ipBuckets = new Map<string, RateBucket>();
let dailyTokensUsed = 0;
let dailyUsdUsed = 0;
let dailyKey = utcDayKey();

export function resetAgentRouterState(): void {
  ipBuckets.clear();
  dailyTokensUsed = 0;
  dailyUsdUsed = 0;
  dailyKey = utcDayKey();
  resetPreflightState();
}

export function corsHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(CORS_HEADERS);
  if (extra) {
    const more = new Headers(extra);
    more.forEach((value, key) => headers.set(key, value));
  }
  return headers;
}

export function handleAgentRouterOptions(): Response {
  return new Response(null, { status: 204, headers: corsHeaders() });
}

export async function handleAgentRouterPost(request: Request, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const started = Date.now();
  const requestId = randomUUID();
  const ipHash = hashIp(clientIp(request));
  rotateDailyIfNeeded();

  const xaiApiKey = (process.env.XAI_API_KEY ?? "").trim();
  const apiKey = (process.env.AGENT_ROUTER_API_KEY || xaiApiKey).trim();
  if (!apiKey) {
    return jsonError(503, "Publisher-funded router not configured", "router_unavailable");
  }

  const declaredLength = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return jsonError(413, "Request body is too large.", "request_too_large");
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    return jsonError(413, "Request body is too large.", "request_too_large");
  }

  let body: ChatBody;
  try {
    body = JSON.parse(raw) as ChatBody;
  } catch {
    return jsonError(400, "Request body must be JSON.", "invalid_request");
  }

  const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : null;
  if (!messages || messages.length === 0) {
    return jsonError(400, "messages must be a non-empty array.", "invalid_request");
  }
  if (messages.length > MAX_MESSAGES) {
    return jsonError(400, `messages cannot exceed ${MAX_MESSAGES} items.`, "invalid_request");
  }

  const rate = consumeRateLimit(ipHash);
  if (!rate.ok) {
    return jsonError(429, rate.message, "rate_limited", { "Retry-After": String(rate.retryAfter) });
  }

  if (budgetExceeded()) {
    return jsonError(429, "Daily publisher-funded budget exhausted; please configure BYOK.", "budget_exceeded");
  }

  const requestedModel = resolveModel(body.model);
  const maxTokens = clampMaxTokens(body.max_tokens);
  const upstreamBase = (process.env.AGENT_ROUTER_UPSTREAM_URL || DEFAULT_UPSTREAM).replace(/\/$/, "");
  const preflight = await beginPreflight({
    request,
    messages,
    model: requestedModel,
    allowedModels: allowedModels(),
    maxTokens,
    tools: body.tools,
    apiKey,
    upstreamBase,
    fetchImpl,
    ipHash,
  });

  switch (preflight.kind) {
    case "replay": {
      const headers = corsHeaders({
        ...preflight.cached.headers,
        "X-Preflight-Task-Id": preflight.taskId,
        "X-Preflight-Ledger": "replay",
      });
      return Response.json(preflight.cached.body, { status: preflight.cached.status, headers });
    }
    case "halt":
      return jsonError(preflight.status, preflight.message, preflight.type, {
        "X-Preflight-Task-Id": preflight.taskId,
      });
    case "proceed":
      break;
    default: {
      const exhaustive: never = preflight;
      throw new Error(`Unhandled preflight result: ${JSON.stringify(exhaustive)}`);
    }
  }

  const model = preflight.model;
  const upstreamBody: Record<string, unknown> = {
    model,
    messages: preflight.messages,
    stream: false,
    max_tokens: maxTokens,
  };
  if (body.tools !== undefined) upstreamBody.tools = body.tools;
  if (body.tool_choice !== undefined) upstreamBody.tool_choice = body.tool_choice;
  if (typeof body.temperature === "number") upstreamBody.temperature = body.temperature;
  if (body.response_format !== undefined) upstreamBody.response_format = body.response_format;

  let upstream: Response;
  try {
    const delayed = await callWithDelayRecognition({
      fetchImpl,
      url: `${preflight.upstreamBase}/chat/completions`,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${preflight.apiKey}`,
        },
        body: JSON.stringify(upstreamBody),
      },
      model,
      taskId: preflight.taskId,
    });
    upstream = delayed.response;
  } catch (error) {
    finishPreflightFailure(preflight.taskId);
    logUsage({
      requestId,
      ipHash,
      model,
      status: 502,
      latencyMs: Date.now() - started,
      usage: emptyUsage(),
      estimatedUsd: 0,
    });
    const diagnosis =
      error instanceof DelayEscalationError
        ? error.message
        : "Publisher-funded router could not reach the upstream model.";
    return jsonError(502, diagnosis, "upstream_unavailable", { "X-Preflight-Task-Id": preflight.taskId });
  }

  const rawUpstream = await upstream.text();
  const payload = parseUpstreamPayload(rawUpstream);
  const usage = readUsage(payload.usage, messages, payload);
  const estimatedUsd = estimateUsd(usage);
  dailyTokensUsed += usage.total_tokens;
  dailyUsdUsed += estimatedUsd;

  logUsage({
    requestId,
    ipHash,
    model,
    status: upstream.status,
    latencyMs: Date.now() - started,
    usage,
    estimatedUsd,
  });

  const remainingUsd = Math.max(0, dailyUsdCap() - dailyUsdUsed);
  const headers = corsHeaders({
    "X-Agent-Router-Tokens": String(usage.total_tokens),
    "X-Agent-Router-Budget-Remaining-Usd": remainingUsd.toFixed(6),
    "X-Preflight-Task-Id": preflight.taskId,
    "X-Preflight-Ledger": "fresh",
  });

  if (!upstream.ok) {
    finishPreflightFailure(preflight.taskId);
    const upstreamError = readUpstreamError(payload, rawUpstream);
    const message = redactSecrets(upstreamError.message, apiKey, xaiApiKey, preflight.apiKey);
    const error: { message: string; type: "upstream_error"; upstream_code?: string } = {
      message,
      type: "upstream_error",
    };
    if (upstreamError.code) error.upstream_code = redactSecrets(upstreamError.code, apiKey, xaiApiKey, preflight.apiKey);
    return Response.json(
      { error },
      { status: upstream.status >= 400 ? upstream.status : 502, headers },
    );
  }

  finishPreflightSuccess({
    taskId: preflight.taskId,
    sessionId: preflight.sessionId,
    pipelineId: preflight.pipelineId,
    taskType: preflight.taskType,
    tokens: usage.total_tokens,
    cached: {
      status: 200,
      body: payload,
      headers: {
        "X-Agent-Router-Tokens": String(usage.total_tokens),
        "X-Agent-Router-Budget-Remaining-Usd": remainingUsd.toFixed(6),
      },
    },
  });

  return Response.json(payload, { status: 200, headers });
}

function jsonError(status: number, message: string, type: string, extra?: HeadersInit): Response {
  return Response.json({ error: { message, type } }, { status, headers: corsHeaders(extra) });
}

type UpstreamPayload = {
  usage?: Partial<Usage>;
  choices?: unknown;
  error?: unknown;
  code?: unknown;
};

function parseUpstreamPayload(raw: string): UpstreamPayload {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") return parsed as UpstreamPayload;
  } catch {
    // Non-JSON bodies are handled by the upstream error path.
  }
  return {};
}

function readUpstreamError(payload: UpstreamPayload, rawText: string): { message: string; code?: string } {
  const topCode = typeof payload.code === "string" && payload.code ? payload.code : undefined;
  const error = payload.error;
  if (typeof error === "string" && error.trim()) {
    return { message: error, code: topCode };
  }
  if (error && typeof error === "object") {
    const nested = error as { message?: unknown; code?: unknown };
    const nestedCode = typeof nested.code === "string" && nested.code ? nested.code : topCode;
    if (typeof nested.message === "string" && nested.message) {
      return { message: nested.message, code: nestedCode };
    }
  }
  const trimmed = rawText.trim();
  if (trimmed) return { message: trimmed, code: topCode };
  return { message: "Upstream model request failed", code: topCode };
}

function redactSecrets(text: string, ...secrets: string[]): string {
  let redacted = text.replace(/xai-[A-Za-z0-9_-]+/g, "[REDACTED]").replace(/Bearer\s+\S+/gi, "[REDACTED]");
  for (const secret of secrets) {
    if (secret) redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}

function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim() || "unknown";
  return request.headers.get("x-real-ip") || "unknown";
}

function hashIp(ip: string): string {
  return createHash("sha256").update(ip).digest("hex").slice(0, 16);
}

function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

function rotateDailyIfNeeded(): void {
  const today = utcDayKey();
  if (today === dailyKey) return;
  dailyKey = today;
  dailyTokensUsed = 0;
  dailyUsdUsed = 0;
  ipBuckets.clear();
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function envFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function dailyTokenCap(): number {
  return envInt("AGENT_ROUTER_DAILY_TOKEN_CAP", DEFAULT_DAILY_TOKENS);
}

function dailyUsdCap(): number {
  return envFloat("AGENT_ROUTER_DAILY_USD_CAP", DEFAULT_DAILY_USD);
}

function budgetExceeded(): boolean {
  return dailyTokensUsed >= dailyTokenCap() || dailyUsdUsed >= dailyUsdCap();
}

function consumeRateLimit(ipHash: string): { ok: true } | { ok: false; message: string; retryAfter: number } {
  const now = Date.now();
  const rpm = envInt("AGENT_ROUTER_RPM_PER_IP", DEFAULT_RPM);
  const rpd = envInt("AGENT_ROUTER_RPD_PER_IP", DEFAULT_RPD);
  const bucket = ipBuckets.get(ipHash) || { minute: [], day: [] };
  bucket.minute = bucket.minute.filter((stamp) => now - stamp < 60_000);
  bucket.day = bucket.day.filter((stamp) => now - stamp < 86_400_000);
  if (bucket.minute.length >= rpm) {
    const retryAfter = Math.max(1, Math.ceil((60_000 - (now - bucket.minute[0]!)) / 1000));
    ipBuckets.set(ipHash, bucket);
    return { ok: false, message: "Rate limit exceeded for this address. Try again shortly.", retryAfter };
  }
  if (bucket.day.length >= rpd) {
    const retryAfter = Math.max(1, Math.ceil((86_400_000 - (now - bucket.day[0]!)) / 1000));
    ipBuckets.set(ipHash, bucket);
    return { ok: false, message: "Daily rate limit exceeded for this address.", retryAfter };
  }
  bucket.minute.push(now);
  bucket.day.push(now);
  ipBuckets.set(ipHash, bucket);
  return { ok: true };
}

function allowedModels(): string[] {
  const fallback = process.env.AGENT_ROUTER_MODEL || DEFAULT_MODEL;
  const listed = (process.env.AGENT_ROUTER_ALLOWED_MODELS || fallback)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!listed.includes(fallback)) listed.unshift(fallback);
  return listed;
}

function resolveModel(requested: unknown): string {
  const fallback = process.env.AGENT_ROUTER_MODEL || DEFAULT_MODEL;
  const allowed = allowedModels();
  if (typeof requested !== "string" || !requested.trim() || requested.trim() === "default") return fallback;
  return allowed.includes(requested.trim()) ? requested.trim() : fallback;
}

function clampMaxTokens(value: unknown): number {
  const ceiling = envInt("AGENT_ROUTER_MAX_TOKENS", DEFAULT_MAX_TOKENS);
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return ceiling;
  return Math.min(Math.floor(value), ceiling);
}

function emptyUsage(): Usage {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

function readUsage(usage: Partial<Usage> | undefined, messages: ChatMessage[], payload: unknown): Usage {
  const prompt = Number(usage?.prompt_tokens);
  const completion = Number(usage?.completion_tokens);
  const total = Number(usage?.total_tokens);
  if (Number.isFinite(prompt) && Number.isFinite(completion)) {
    return {
      prompt_tokens: Math.max(0, Math.floor(prompt)),
      completion_tokens: Math.max(0, Math.floor(completion)),
      total_tokens: Number.isFinite(total) ? Math.max(0, Math.floor(total)) : Math.max(0, Math.floor(prompt + completion)),
    };
  }
  const promptEstimate = Math.max(1, Math.ceil(JSON.stringify(messages).length / 4));
  const completionEstimate = Math.max(0, Math.ceil(JSON.stringify(payload).length / 4));
  return {
    prompt_tokens: promptEstimate,
    completion_tokens: completionEstimate,
    total_tokens: promptEstimate + completionEstimate,
  };
}

function estimateUsd(usage: Usage): number {
  const input = envFloat("AGENT_ROUTER_INPUT_COST_PER_1M", DEFAULT_INPUT_COST);
  const output = envFloat("AGENT_ROUTER_OUTPUT_COST_PER_1M", DEFAULT_OUTPUT_COST);
  return (usage.prompt_tokens / 1_000_000) * input + (usage.completion_tokens / 1_000_000) * output;
}

function logUsage(entry: {
  requestId: string;
  ipHash: string;
  model: string;
  status: number;
  latencyMs: number;
  usage: Usage;
  estimatedUsd: number;
}): void {
  console.info(
    JSON.stringify({
      event: "agent_router_usage",
      ts: new Date().toISOString(),
      request_id: entry.requestId,
      ip_hash: entry.ipHash,
      model: entry.model,
      status: entry.status,
      latency_ms: entry.latencyMs,
      prompt_tokens: entry.usage.prompt_tokens,
      completion_tokens: entry.usage.completion_tokens,
      total_tokens: entry.usage.total_tokens,
      estimated_usd: Number(entry.estimatedUsd.toFixed(8)),
      daily_tokens_used: dailyTokensUsed,
      daily_usd_used: Number(dailyUsdUsed.toFixed(8)),
    }),
  );
}
