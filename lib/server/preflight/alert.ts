import { appendAudit } from "@/lib/server/preflight/audit-log";
import {
  alertEmail,
  alertSms,
  alertWebhookUrl,
  preflightDryRun,
} from "@/lib/server/preflight/config";
import { redactSecrets } from "@/lib/server/preflight/redact";

export type AlertChannel = "webhook" | "email" | "sms" | "log";

export type AlertPayload = {
  title: string;
  diagnosis: string;
  taskId?: string;
  gate: string;
};

export function resetAlertState(): void {
  lastAlerts.length = 0;
}

const lastAlerts: Array<AlertPayload & { channel: AlertChannel; dryRun: boolean }> = [];

export function getRecentAlerts(): Array<AlertPayload & { channel: AlertChannel; dryRun: boolean }> {
  return lastAlerts.map((alert) => ({ ...alert }));
}

export async function emitAlert(
  payload: AlertPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<{ channel: AlertChannel; dryRun: boolean }> {
  const safe: AlertPayload = {
    title: redactSecrets(payload.title),
    diagnosis: redactSecrets(payload.diagnosis),
    taskId: payload.taskId,
    gate: payload.gate,
  };
  const channel = pickChannel();
  const dryRun = preflightDryRun();
  lastAlerts.push({ ...safe, channel, dryRun });

  if (dryRun) {
    appendAudit({
      gate: "alert",
      decision: "dry_run",
      reason: `Dry-run alert via ${channel}: ${safe.diagnosis}`,
      taskId: safe.taskId,
      details: { channel, title: safe.title },
    });
    return { channel, dryRun: true };
  }

  try {
    switch (channel) {
      case "webhook": {
        const url = alertWebhookUrl();
        await fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            source: "voicetrip-preflight",
            title: safe.title,
            diagnosis: safe.diagnosis,
            task_id: safe.taskId,
            gate: safe.gate,
          }),
        });
        break;
      }
      case "email":
      case "sms":
      case "log":
        console.info(
          JSON.stringify({
            event: "preflight_alert",
            channel,
            title: safe.title,
            diagnosis: safe.diagnosis,
            task_id: safe.taskId,
            destination: channel === "email" ? alertEmail() : channel === "sms" ? alertSms() : "console",
          }),
        );
        break;
      default: {
        const exhaustive: never = channel;
        throw new Error(`Unhandled alert channel: ${exhaustive}`);
      }
    }
    appendAudit({
      gate: "alert",
      decision: "allow",
      reason: `Alert emitted via ${channel}: ${safe.diagnosis}`,
      taskId: safe.taskId,
      details: { channel },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "alert failed";
    appendAudit({
      gate: "alert",
      decision: "halt",
      reason: `Alert hook failed on ${channel}: ${redactSecrets(message)}`,
      taskId: safe.taskId,
      details: { channel },
    });
  }
  return { channel, dryRun: false };
}

function pickChannel(): AlertChannel {
  if (alertWebhookUrl()) return "webhook";
  if (alertEmail()) return "email";
  if (alertSms()) return "sms";
  return "log";
}
