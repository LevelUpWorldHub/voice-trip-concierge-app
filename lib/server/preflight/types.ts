export type TaskType = "probe" | "generation" | "research";

export type GateName =
  | "compression"
  | "ledger"
  | "health"
  | "budget"
  | "delay"
  | "alert"
  | "preflight";

export type GateDecision =
  | "allow"
  | "skip"
  | "resume"
  | "replay"
  | "compress"
  | "downgrade"
  | "fallback"
  | "retry"
  | "reroute"
  | "halt"
  | "escalate"
  | "dry_run";

export type DelayClass = "ok" | "slow" | "stuck" | "dead";

export type ChatMessage = {
  role?: unknown;
  content?: unknown;
  name?: unknown;
  tool_call_id?: unknown;
  tool_calls?: unknown;
};

export type AuditEntry = {
  seq: number;
  ts: string;
  gate: GateName;
  decision: GateDecision;
  reason: string;
  taskId?: string;
  details?: Record<string, unknown>;
  prevHash: string;
  hash: string;
};

export type HealthSnapshot = {
  provider: string;
  fingerprint: string;
  healthy: boolean;
  reason: string;
  models: string[];
  checkedAt: number;
  expiresAt: number;
  dryRun: boolean;
};

export type LedgerStatus = "in_flight" | "completed" | "failed";

export type CachedRouterResult = {
  status: number;
  body: unknown;
  headers: Record<string, string>;
};

export type PreflightHalt = {
  kind: "halt";
  status: number;
  message: string;
  type: string;
  taskId: string;
};

export type PreflightReplay = {
  kind: "replay";
  taskId: string;
  cached: CachedRouterResult;
};

export type PreflightProceed = {
  kind: "proceed";
  taskId: string;
  sessionId: string;
  pipelineId: string;
  taskType: TaskType;
  model: string;
  messages: ChatMessage[];
  upstreamBase: string;
  apiKey: string;
  estimatedPromptTokens: number;
  originalPromptTokens: number;
  compressed: boolean;
  downgraded: boolean;
};

export type PreflightResult = PreflightHalt | PreflightReplay | PreflightProceed;
