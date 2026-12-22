import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectSecrets, isDryRun, redactSecrets, runUptimeCheck } from "@/lib/uptime";

const TARGET = "https://voicetrip.tech/api/agent-router/v1/chat/completions";
const FIXED_NOW = new Date("2026-12-22T03:00:00.000Z");

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("uptime probe", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs timestamp and status for a 200 OK probe and does not alert", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(TARGET);
      return jsonResponse(200, {
        choices: [{ message: { role: "assistant", content: "OK" } }],
      });
    });
    const lines: string[] = [];
    const outcome = await runUptimeCheck({
      env: {
        UPTIME_DRY_RUN: "false",
        UPTIME_TARGET_URL: TARGET,
        RESEND_API_KEY: "re_live_secret_key",
        UPTIME_ALERT_EMAIL_TO: "ops@example.com",
        UPTIME_ALERT_EMAIL_FROM: "alerts@example.com",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => FIXED_NOW,
      writeLog: (line) => {
        lines.push(line);
      },
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.log).toMatchObject({
      event: "uptime_probe",
      ts: "2026-12-22T03:00:00.000Z",
      target: TARGET,
      status: 200,
      ok: true,
      alert: "none",
    });
    expect(outcome.log.latency_ms).toBeGreaterThanOrEqual(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("2026-12-22T03:00:00.000Z");
    expect(lines[0]).toContain('"status":200');
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const sent = JSON.parse(String(init.body));
    expect(sent.max_tokens).toBe(8);
    expect(sent.messages[0].content).toBe("OK");
  });

  it("logs timestamp and status for a non-200 probe and triggers a non-xAI alert", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === TARGET) {
        return jsonResponse(503, { error: { message: "Publisher-funded router not configured", type: "router_unavailable" } });
      }
      if (url === "https://api.resend.com/emails") {
        return jsonResponse(200, { id: "email_123" });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const lines: string[] = [];
    const outcome = await runUptimeCheck({
      env: {
        UPTIME_DRY_RUN: "false",
        UPTIME_TARGET_URL: TARGET,
        RESEND_API_KEY: "re_live_secret_key",
        UPTIME_ALERT_EMAIL_TO: "ops@example.com",
        UPTIME_ALERT_EMAIL_FROM: "alerts@example.com",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => FIXED_NOW,
      writeLog: (line) => {
        lines.push(line);
      },
    });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log).toMatchObject({
      ts: "2026-12-22T03:00:00.000Z",
      status: 503,
      ok: false,
      alert: "sent",
    });
    expect(lines[0]).toContain("2026-12-22T03:00:00.000Z");
    expect(lines[0]).toContain('"status":503');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[1]?.[0])).toBe("https://api.resend.com/emails");
    const alertCall = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect(String(alertCall[1].body)).not.toContain("re_live_secret_key");
    expect(lines[0]).not.toContain("re_live_secret_key");
  });

  it("logs a network error and triggers a non-xAI alert", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === TARGET) {
        throw new Error("connect ECONNREFUSED");
      }
      if (url === "https://api.resend.com/emails") {
        return jsonResponse(200, { id: "email_456" });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const outcome = await runUptimeCheck({
      env: {
        UPTIME_DRY_RUN: "false",
        UPTIME_TARGET_URL: TARGET,
        RESEND_API_KEY: "re_live_secret_key",
        UPTIME_ALERT_EMAIL_TO: "ops@example.com",
        UPTIME_ALERT_EMAIL_FROM: "alerts@example.com",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => FIXED_NOW,
      writeLog: () => undefined,
    });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log.ts).toBe("2026-12-22T03:00:00.000Z");
    expect(outcome.log.status).toBeNull();
    expect(outcome.log.ok).toBe(false);
    expect(outcome.log.alert).toBe("sent");
    expect(outcome.log.error).toMatch(/ECONNREFUSED/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("treats a 200 response with an empty completion as a failure", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === TARGET) {
        return jsonResponse(200, { choices: [{ message: { role: "assistant", content: "   " } }] });
      }
      return jsonResponse(200, { id: "email_789" });
    });
    const outcome = await runUptimeCheck({
      env: {
        UPTIME_DRY_RUN: "false",
        UPTIME_TARGET_URL: TARGET,
        UPTIME_ALERT_WEBHOOK_URL: "https://alerts.example.com/hook",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => FIXED_NOW,
      writeLog: () => undefined,
    });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.log.status).toBe(200);
    expect(outcome.log.alert).toBe("sent");
    expect(outcome.log.error).toMatch(/empty/i);
  });

  it("redacts API keys, tokens, and bearer credentials from logs and alerts", async () => {
    const secret = "xai-super-secret-token-value";
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === TARGET) {
        return jsonResponse(502, {
          error: { message: `upstream rejected Bearer ${secret} and key ${secret}` },
        });
      }
      expect(String(init?.body)).not.toContain(secret);
      expect(String(init?.body)).toContain("[REDACTED]");
      return jsonResponse(200, { id: "email_redact" });
    });
    const lines: string[] = [];
    const outcome = await runUptimeCheck({
      env: {
        UPTIME_DRY_RUN: "false",
        UPTIME_TARGET_URL: TARGET,
        XAI_API_KEY: secret,
        RESEND_API_KEY: "re_live_secret_key",
        UPTIME_ALERT_EMAIL_TO: "ops@example.com",
        UPTIME_ALERT_EMAIL_FROM: "alerts@example.com",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => FIXED_NOW,
      writeLog: (line) => {
        lines.push(line);
      },
    });

    expect(outcome.log.error).toBeDefined();
    expect(outcome.log.error).not.toContain(secret);
    expect(outcome.log.error).toContain("[REDACTED]");
    expect(lines.join("\n")).not.toContain(secret);
    expect(lines.join("\n")).not.toContain("re_live_secret_key");
    expect(redactSecrets(`leak ${secret}`, collectSecrets({ XAI_API_KEY: secret }))).toBe("leak [REDACTED]");
  });

  it("defaults to dry-run and does not send alerts", async () => {
    expect(isDryRun({})).toBe(true);
    expect(isDryRun({ UPTIME_DRY_RUN: "true" })).toBe(true);
    expect(isDryRun({ UPTIME_DRY_RUN: "false" })).toBe(false);

    const fetchImpl = vi.fn(async () => jsonResponse(500, { error: { message: "boom" } }));
    const dir = await mkdtemp(path.join(tmpdir(), "uptime-"));
    const logPath = path.join(dir, "probe.jsonl");
    const outcome = await runUptimeCheck({
      env: {
        UPTIME_TARGET_URL: TARGET,
        UPTIME_LOG_PATH: logPath,
        RESEND_API_KEY: "re_live_secret_key",
        UPTIME_ALERT_EMAIL_TO: "ops@example.com",
        UPTIME_ALERT_EMAIL_FROM: "alerts@example.com",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => FIXED_NOW,
      writeLog: () => undefined,
    });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log.dry_run).toBe(true);
    expect(outcome.log.alert).toBe("dry_run");
    expect(outcome.log.ts).toBe("2026-12-22T03:00:00.000Z");
    expect(outcome.log.status).toBe(500);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const written = await readFile(logPath, "utf8");
    expect(written).toContain("2026-12-22T03:00:00.000Z");
    expect(written).toContain('"status":500');
    expect(written).not.toContain("re_live_secret_key");
  });
});
