# Uptime probe

`/api/health` checks map, routing, and weather services. It does not call the publisher-funded Agents router or xAI. Today's outage showed that gap: the site could look healthy while `POST /api/agent-router/v1/chat/completions` failed.

This probe hits that chat endpoint every 5 minutes with a tiny completion (`max_tokens: 8`, prompt `OK`) and a 15 second timeout. A pass requires HTTP 200 and a non-empty `choices[0].message.content`. Failures alert through email or SMS providers that do not depend on xAI.

## Run it

```bash
# Local default is dry-run: probe and log, do not send alerts.
npm run uptime

# Live alerts, only after the secrets below are set:
UPTIME_DRY_RUN=false npm run uptime
```

Each run prints one JSON line with ISO-8601 UTC `ts`, `target`, `status`, `latency_ms`, `ok`, `dry_run`, `alert`, and a redacted `error` when the probe fails. Set `UPTIME_LOG_PATH` to append the same JSONL record to a file.

The GitHub Actions workflow `.github/workflows/uptime.yml` runs on `*/5 * * * *` after this lands on `main`, and can also be started with **workflow_dispatch**. Scheduled workflows do not run from a pull request branch.

## GitHub Actions secrets

Add these under **Settings → Secrets and variables → Actions**. Configure at least one complete channel. The probe itself needs no xAI key.

Email via Resend:

- `RESEND_API_KEY`
- `UPTIME_ALERT_EMAIL_TO`
- `UPTIME_ALERT_EMAIL_FROM`

Email via SMTP:

- `UPTIME_SMTP_HOST`
- `UPTIME_SMTP_PORT` (optional, default `587`; use `465` for implicit TLS)
- `UPTIME_SMTP_USER`
- `UPTIME_SMTP_PASS`
- `UPTIME_SMTP_FROM` (falls back to `UPTIME_ALERT_EMAIL_FROM`)
- `UPTIME_ALERT_EMAIL_TO`

Generic webhook (email or SMS gateway):

- `UPTIME_ALERT_WEBHOOK_URL`
- `UPTIME_ALERT_WEBHOOK_SECRET` (optional Bearer token)

SMS via Twilio:

- `TWILIO_ACCOUNT_SID`
- `TWILIO_AUTH_TOKEN`
- `TWILIO_FROM_NUMBER`
- `UPTIME_ALERT_SMS_TO`

Optional vars:

- `UPTIME_TARGET_URL` (defaults to the production chat completions URL)
- `UPTIME_TIMEOUT_MS` (defaults to `15000`)
- `UPTIME_DRY_RUN` (`true` unless set to `false`)
- `UPTIME_LOG_PATH`

If a probe fails and no channel is configured, the workflow still fails and uploads `uptime-probe.jsonl`. Logs and alerts never include API keys, tokens, or passwords.

A 5-minute cadence is 288 requests per day. If the probe starts receiving HTTP 429, raise `AGENT_ROUTER_RPD_PER_IP` on the Vercel project so the monitor is not mistaken for an outage.
