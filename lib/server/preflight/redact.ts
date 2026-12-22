import { createHash } from "node:crypto";

const SECRET_PATTERNS: RegExp[] = [
  /xai-[A-Za-z0-9_-]+/g,
  /Bearer\s+\S+/gi,
  /sk-[A-Za-z0-9_-]+/g,
  /(?:api[_-]?key|authorization|token|secret)\s*[:=]\s*["']?[^\s"',}]+/gi,
];

export function collectSecrets(...extra: Array<string | undefined>): string[] {
  const values = [
    process.env.XAI_API_KEY,
    process.env.AGENT_ROUTER_API_KEY,
    process.env.AGENT_ROUTER_FALLBACK_API_KEY,
    ...extra,
  ];
  return values.map((value) => (value ?? "").trim()).filter((value) => value.length >= 8);
}

export function redactSecrets(text: string, ...extra: Array<string | undefined>): string {
  let redacted = text;
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, "[REDACTED]");
  }
  for (const secret of collectSecrets(...extra)) {
    redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}

export function fingerprintSecret(secret: string): string {
  if (!secret) return "missing";
  return createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

export function redactValue(value: unknown, ...extra: Array<string | undefined>): unknown {
  if (typeof value === "string") return redactSecrets(value, ...extra);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, ...extra));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (/key|token|secret|authorization|password/i.test(key)) {
        output[key] = "[REDACTED]";
      } else {
        output[key] = redactValue(nested, ...extra);
      }
    }
    return output;
  }
  return value;
}
