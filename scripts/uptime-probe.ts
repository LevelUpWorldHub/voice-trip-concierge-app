import { runUptimeCheck } from "../lib/uptime";

async function main(): Promise<void> {
  const outcome = await runUptimeCheck();
  process.exit(outcome.exitCode);
}

void main();
