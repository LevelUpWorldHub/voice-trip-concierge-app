import { appendFile } from "node:fs/promises";
import net from "node:net";
import tls from "node:tls";

export const DEFAULT_TARGET_URL = "https://voicetrip.tech/api/agent-router/v1/chat/completions";
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_TOKENS = 8;
export const PROBE_PROMPT = "OK";

const SECRET_ENV_NAMES = [
  "RESEND_API_KEY",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_FROM_NUMBER",
  "UPTIME_ALERT_SMS_TO",
  "UPTIME_ALERT_WEBHOOK_URL",
  "UPTIME_ALERT_WEBHOOK_SECRET",
  "UPTIME_SMTP_PASS",
  "UPTIME_SMTP_USER",
  "XAI_API_KEY",
  "AGENT_ROUTER_API_KEY",
] as const;

export type ProbeLog = {
  event: "uptime_probe";
  ts: string;
  target: string;
  status: number | null;
  latency_ms: number;
  ok: boolean;
  dry_run: boolean;
  alert: "none" | "dry_run" | "sent" | "unconfigured" | "failed";
  error?: string;
};

export type ProbeOutcome = {
  log: ProbeLog;
  exitCode: number;
};

export type SmtpMessage = {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  to: string;
  subject: string;
  text: string;
};

export type EnvMap = Record<string, string | undefined>;

export type UptimeDeps = {
  env?: EnvMap;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  writeLog?: (line: string) => void | Promise<void>;
  sendSmtp?: (message: SmtpMessage) => Promise<void>;
};

type CompletionBody = {
  choices?: Array<{
    message?: {
      content?: unknown;
    };
  }>;
};

export function isDryRun(env: EnvMap = process.env): boolean {
  const raw = (env.UPTIME_DRY_RUN ?? "").trim().toLowerCase();
  if (!raw) return true;
  return raw !== "false" && raw !== "0" && raw !== "no";
}

export function collectSecrets(env: EnvMap = process.env): string[] {
  const values = new Set<string>();
  for (const name of SECRET_ENV_NAMES) {
    const value = env[name]?.trim();
    if (value) values.add(value);
  }
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (/(KEY|TOKEN|SECRET|PASS|PASSWORD|AUTH)$/i.test(name) && value.trim()) {
      values.add(value.trim());
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string, secrets: string[] = []): string {
  let redacted = text
    .replace(/xai-[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/re_[A-Za-z0-9]+/g, "[REDACTED]")
    .replace(/Bearer\s+\S+/gi, "[REDACTED]")
    .replace(/(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi, "$1=[REDACTED]");
  for (const secret of secrets) {
    if (secret) redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}

export function readCompletionContent(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const choices = (payload as CompletionBody).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const content = choices[0]?.message?.content;
  if (typeof content !== "string") return null;
  const trimmed = content.trim();
  return trimmed ? trimmed : null;
}

export function targetUrl(env: EnvMap = process.env): string {
  return (env.UPTIME_TARGET_URL || DEFAULT_TARGET_URL).trim() || DEFAULT_TARGET_URL;
}

export function timeoutMs(env: EnvMap = process.env): number {
  const raw = Number(env.UPTIME_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  return DEFAULT_TIMEOUT_MS;
}

export async function runUptimeCheck(deps: UptimeDeps = {}): Promise<ProbeOutcome> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const secrets = collectSecrets(env);
  const dryRun = isDryRun(env);
  const target = targetUrl(env);
  const started = Date.now();
  const ts = now().toISOString();

  let status: number | null = null;
  let ok = false;
  let error: string | undefined;

  try {
    const response = await fetchImpl(target, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "VoiceTripUptimeProbe/1.0",
      },
      body: JSON.stringify({
        model: "default",
        messages: [{ role: "user", content: PROBE_PROMPT }],
        max_tokens: DEFAULT_MAX_TOKENS,
        temperature: 0,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs(env)),
    });
    status = response.status;
    const raw = await response.text();
    if (response.status !== 200) {
      error = summarizeHttpError(response.status, raw);
    } else {
      const parsed = parseJson(raw);
      if (parsed === undefined) {
        error = "Malformed completion response: body was not JSON.";
      } else if (!readCompletionContent(parsed)) {
        error = "Malformed completion response: missing or empty choices[0].message.content.";
      } else {
        ok = true;
      }
    }
  } catch (caught) {
    status = null;
    error = summarizeCaughtError(caught);
  }

  const latency = Date.now() - started;
  let alert: ProbeLog["alert"] = "none";

  if (!ok) {
    if (dryRun) {
      alert = "dry_run";
    } else {
      try {
        const sent = await sendAlerts(
          {
            ts,
            target,
            status,
            latency_ms: latency,
            error: error ?? "Probe failed",
          },
          { env, fetchImpl, sendSmtp: deps.sendSmtp ?? sendSmtpMail, secrets },
        );
        alert = sent ? "sent" : "unconfigured";
      } catch (caught) {
        alert = "failed";
        const alertError = redactSecrets(summarizeCaughtError(caught), secrets);
        error = error ? `${error}; alert delivery failed: ${alertError}` : `Alert delivery failed: ${alertError}`;
      }
    }
  }

  const log: ProbeLog = {
    event: "uptime_probe",
    ts,
    target,
    status,
    latency_ms: latency,
    ok,
    dry_run: dryRun,
    alert,
  };
  if (error) log.error = redactSecrets(error, secrets);

  const line = JSON.stringify(log);
  if (deps.writeLog) {
    await deps.writeLog(line);
  } else {
    console.log(line);
  }
  const logPath = env.UPTIME_LOG_PATH?.trim();
  if (logPath) {
    await appendFile(logPath, `${line}\n`, "utf8");
  }

  return { log, exitCode: ok ? 0 : 1 };
}

function parseJson(raw: string): unknown | undefined {
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function summarizeHttpError(status: number, raw: string): string {
  const parsed = parseJson(raw);
  if (parsed && typeof parsed === "object") {
    const error = (parsed as { error?: unknown }).error;
    if (typeof error === "string" && error.trim()) {
      return `HTTP ${status}: ${error.trim()}`;
    }
    if (error && typeof error === "object") {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) {
        return `HTTP ${status}: ${message.trim()}`;
      }
    }
  }
  const snippet = raw.trim().slice(0, 180);
  return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
}

function summarizeCaughtError(caught: unknown): string {
  if (caught instanceof Error) {
    if (caught.name === "TimeoutError" || caught.name === "AbortError") {
      return "Timeout waiting for chat completions probe.";
    }
    return caught.message || caught.name;
  }
  return "Network error during chat completions probe.";
}

async function sendAlerts(
  incident: { ts: string; target: string; status: number | null; latency_ms: number; error: string },
  deps: {
    env: EnvMap;
    fetchImpl: typeof fetch;
    sendSmtp: (message: SmtpMessage) => Promise<void>;
    secrets: string[];
  },
): Promise<boolean> {
  const subject = "Voice Trip uptime probe failed";
  const text = [
    "Voice Trip chat completions probe failed.",
    `Timestamp: ${incident.ts}`,
    `Target: ${incident.target}`,
    `HTTP status: ${incident.status ?? "none"}`,
    `Latency ms: ${incident.latency_ms}`,
    `Error: ${redactSecrets(incident.error, deps.secrets)}`,
  ].join("\n");

  const jobs: Array<Promise<void>> = [];
  const resendKey = deps.env.RESEND_API_KEY?.trim();
  const emailTo = deps.env.UPTIME_ALERT_EMAIL_TO?.trim();
  const emailFrom = deps.env.UPTIME_ALERT_EMAIL_FROM?.trim();
  if (resendKey && emailTo && emailFrom) {
    jobs.push(sendResendEmail({ apiKey: resendKey, from: emailFrom, to: emailTo, subject, text }, deps.fetchImpl));
  }

  const webhook = deps.env.UPTIME_ALERT_WEBHOOK_URL?.trim();
  if (webhook) {
    jobs.push(
      sendWebhook(
        webhook,
        {
          event: "uptime_probe_failed",
          ...incident,
          error: redactSecrets(incident.error, deps.secrets),
          subject,
          text,
        },
        deps.env.UPTIME_ALERT_WEBHOOK_SECRET?.trim(),
        deps.fetchImpl,
      ),
    );
  }

  const smtpHost = deps.env.UPTIME_SMTP_HOST?.trim();
  const smtpUser = deps.env.UPTIME_SMTP_USER?.trim();
  const smtpPass = deps.env.UPTIME_SMTP_PASS?.trim();
  const smtpFrom = deps.env.UPTIME_SMTP_FROM?.trim() || emailFrom;
  if (smtpHost && smtpUser && smtpPass && smtpFrom && emailTo) {
    const port = Number(deps.env.UPTIME_SMTP_PORT || "587");
    jobs.push(
      deps.sendSmtp({
        host: smtpHost,
        port: Number.isFinite(port) && port > 0 ? port : 587,
        user: smtpUser,
        pass: smtpPass,
        from: smtpFrom,
        to: emailTo,
        subject,
        text,
      }),
    );
  }

  const twilioSid = deps.env.TWILIO_ACCOUNT_SID?.trim();
  const twilioToken = deps.env.TWILIO_AUTH_TOKEN?.trim();
  const twilioFrom = deps.env.TWILIO_FROM_NUMBER?.trim();
  const smsTo = deps.env.UPTIME_ALERT_SMS_TO?.trim();
  if (twilioSid && twilioToken && twilioFrom && smsTo) {
    jobs.push(
      sendTwilioSms(
        {
          sid: twilioSid,
          token: twilioToken,
          from: twilioFrom,
          to: smsTo,
          body: `Voice Trip probe failed. status=${incident.status ?? "none"} latency_ms=${incident.latency_ms} ${redactSecrets(incident.error, deps.secrets)}`.slice(
            0,
            320,
          ),
        },
        deps.fetchImpl,
      ),
    );
  }

  if (jobs.length === 0) return false;
  await Promise.all(jobs);
  return true;
}

async function sendResendEmail(
  message: { apiKey: string; from: string; to: string; subject: string; text: string },
  fetchImpl: typeof fetch,
): Promise<void> {
  const response = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${message.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: message.from,
      to: [message.to],
      subject: message.subject,
      text: message.text,
    }),
  });
  if (!response.ok) {
    throw new Error(`Resend alert failed with HTTP ${response.status}`);
  }
}

async function sendWebhook(
  url: string,
  payload: Record<string, unknown>,
  secret: string | undefined,
  fetchImpl: typeof fetch,
): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (secret) headers.Authorization = `Bearer ${secret}`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`Webhook alert failed with HTTP ${response.status}`);
  }
}

async function sendTwilioSms(
  message: { sid: string; token: string; from: string; to: string; body: string },
  fetchImpl: typeof fetch,
): Promise<void> {
  const auth = Buffer.from(`${message.sid}:${message.token}`).toString("base64");
  const body = new URLSearchParams({
    From: message.from,
    To: message.to,
    Body: message.body,
  });
  const response = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${message.sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  if (!response.ok) {
    throw new Error(`Twilio alert failed with HTTP ${response.status}`);
  }
}

export async function sendSmtpMail(message: SmtpMessage): Promise<void> {
  const socket = await connectSmtp(message.host, message.port);
  try {
    await expectSmtp(socket, 220);
    await writeSmtp(socket, `EHLO voicetrip-uptime`);
    let greeting = await readSmtp(socket);
    if (!greeting.startsWith("250")) {
      throw new Error("SMTP EHLO failed");
    }
    if (message.port !== 465) {
      await writeSmtp(socket, "STARTTLS");
      await expectSmtp(socket, 220);
      const secure = await upgradeTls(socket, message.host);
      await writeSmtp(secure, "EHLO voicetrip-uptime");
      greeting = await readSmtp(secure);
      if (!greeting.startsWith("250")) {
        throw new Error("SMTP EHLO after STARTTLS failed");
      }
      await authenticateAndSend(secure, message);
      secure.end();
      return;
    }
    await authenticateAndSend(socket, message);
  } finally {
    socket.end();
  }
}

async function authenticateAndSend(socket: net.Socket, message: SmtpMessage): Promise<void> {
  await writeSmtp(socket, "AUTH LOGIN");
  await expectSmtp(socket, 334);
  await writeSmtp(socket, Buffer.from(message.user).toString("base64"));
  await expectSmtp(socket, 334);
  await writeSmtp(socket, Buffer.from(message.pass).toString("base64"));
  await expectSmtp(socket, 235);
  await writeSmtp(socket, `MAIL FROM:<${message.from}>`);
  await expectSmtp(socket, 250);
  await writeSmtp(socket, `RCPT TO:<${message.to}>`);
  await expectSmtp(socket, 250);
  await writeSmtp(socket, "DATA");
  await expectSmtp(socket, 354);
  const data = [
    `From: ${message.from}`,
    `To: ${message.to}`,
    `Subject: ${message.subject}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    message.text.replace(/^\./gm, ".."),
    ".",
  ].join("\r\n");
  socket.write(`${data}\r\n`);
  await expectSmtp(socket, 250);
  await writeSmtp(socket, "QUIT");
}

function connectSmtp(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket: net.Socket = port === 465 ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    const onReady = () => resolve(socket);
    socket.setTimeout(10_000, () => {
      socket.destroy();
      reject(new Error("SMTP connection timed out"));
    });
    socket.once("error", reject);
    socket.once(port === 465 ? "secureConnect" : "connect", onReady);
  });
}

function upgradeTls(socket: net.Socket, host: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername: host }, () => resolve(secure));
    secure.once("error", reject);
  });
}

function writeSmtp(socket: net.Socket, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(`${line}\r\n`, (error) => (error ? reject(error) : resolve()));
  });
}

function readSmtp(socket: net.Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      cleanup();
      resolve(chunk.toString("utf8"));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
    };
    socket.once("data", onData);
    socket.once("error", onError);
  });
}

async function expectSmtp(socket: net.Socket, code: number): Promise<void> {
  const response = await readSmtp(socket);
  if (!response.startsWith(String(code))) {
    throw new Error(`SMTP expected ${code}`);
  }
}
