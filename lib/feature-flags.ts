/** Hackathon builds keep model calls on Firebase AI Logic unless this is exactly "true". */
export function extraAiEnabled(flag: string | undefined = process.env.NEXT_PUBLIC_ENABLE_EXTRA_AI): boolean {
  return flag === "true";
}

/** Returns false without invoking `call`. */
export async function runOnlyWhenExtraAiEnabled(
  enabled: boolean,
  call: () => Promise<void>,
): Promise<boolean> {
  if (!enabled) return false;
  await call();
  return true;
}

/** Uses the visitor's OpenAI-compatible router only when they saved a key. */
export async function selectBrowserRouter<T>(options: {
  hasKey: boolean;
  publisher: () => T;
  compatible: () => T;
}): Promise<T> {
  return options.hasKey ? options.compatible() : options.publisher();
}

/** Local, preview, and non-production hosts call the same-origin publisher router. */
export function publisherRouterBaseUrl(
  manifestBaseUrl: string | undefined,
  hostname: string | undefined = typeof window === "undefined" ? undefined : window.location.hostname,
): string {
  const host = (hostname || "").toLowerCase();
  if (!host || host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".vercel.app")) {
    return "/api/agent-router/v1";
  }
  if (host === "voicetrip.tech" || host === "www.voicetrip.tech") {
    return (manifestBaseUrl || "https://voicetrip.tech/api/agent-router/v1").replace(/\/$/, "");
  }
  return "/api/agent-router/v1";
}

export function grokHealthRow(
  enabled: boolean,
  apiKey: string | undefined,
  model: string | undefined,
): { id: string; label: string; status: "idle" | "off"; detail: string } | null {
  if (!enabled) return null;
  return {
    id: "grok",
    label: "Grok city pulse",
    status: apiKey ? "idle" : "off",
    detail: apiKey
      ? `Ready with ${model || "grok-4.7"}. It is not used for planning.`
      : "Off until XAI_API_KEY is set. Planning does not use it.",
  };
}

export function disabledCityPulse() {
  return {
    enabled: false as const,
    notes: [] as { text: string; citations: string[] }[],
    citations: [] as string[],
    reason: "City pulse is disabled. Inference stays on Firebase AI Logic.",
  };
}
