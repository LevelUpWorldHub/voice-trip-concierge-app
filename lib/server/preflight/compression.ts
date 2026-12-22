import type { ChatMessage } from "@/lib/server/preflight/types";

const BOILERPLATE_PATTERNS: RegExp[] = [
  /^\s*as an ai(?: language model)?[,:]?.*$/gim,
  /^\s*please note that.*$/gim,
  /^\s*i(?:'m| am) (?:just )?an ai.*$/gim,
  /^\s*thank you for (?:your|the) (?:patience|understanding).*$/gim,
  /^\s*this (?:message|response) was generated.*$/gim,
];

const LOG_LINE =
  /^(?:\d{4}-\d{2}-\d{2}[T ][\d:.Z+-]+|\[[^\]]+\]|(?:INFO|DEBUG|WARN|ERROR|TRACE)\b|at\s+\S+\s+\()/i;

export type CompressionResult = {
  messages: ChatMessage[];
  originalTokens: number;
  compressedTokens: number;
  savedRatio: number;
  changed: boolean;
};

export function estimateTokens(value: unknown): number {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return Math.max(1, Math.ceil(text.length / 4));
}

export function compressMessages(messages: ChatMessage[], aggressive = false): CompressionResult {
  const originalTokens = estimateTokens(messages);
  const deduped = dedupeMessages(messages);
  const compressed = deduped.map((message) => compressMessage(message, aggressive));
  const kept = compressed.filter((message) => !isEmptyMessage(message));
  const safe = kept.length > 0 ? kept : messages;
  const compressedTokens = estimateTokens(safe);
  const savedRatio = originalTokens === 0 ? 0 : Math.max(0, (originalTokens - compressedTokens) / originalTokens);
  return {
    messages: safe,
    originalTokens,
    compressedTokens,
    savedRatio,
    changed: JSON.stringify(safe) !== JSON.stringify(messages),
  };
}

function compressMessage(message: ChatMessage, aggressive: boolean): ChatMessage {
  if (typeof message.content !== "string") return { ...message };
  let content = message.content.replace(/\r\n/g, "\n");
  content = stripBoilerplate(content);
  content = summarizeLogBlocks(content, aggressive);
  content = dedupeParagraphs(content);
  content = collapseWhitespace(content);
  if (aggressive) content = summarizeVerboseHistory(content);
  return { ...message, content };
}

function stripBoilerplate(content: string): string {
  let next = content;
  for (const pattern of BOILERPLATE_PATTERNS) {
    next = next.replace(pattern, "");
  }
  return next;
}

function summarizeLogBlocks(content: string, aggressive: boolean): string {
  const lines = content.split("\n");
  const output: string[] = [];
  let block: string[] = [];

  const flush = () => {
    if (block.length === 0) return;
    const minLines = aggressive ? 3 : 6;
    if (block.length >= minLines) {
      const first = block[0]!.slice(0, 120);
      const last = block[block.length - 1]!.slice(0, 120);
      output.push(`[log summary: ${block.length} lines; first="${first}"; last="${last}"]`);
    } else {
      output.push(...block);
    }
    block = [];
  };

  for (const line of lines) {
    if (LOG_LINE.test(line.trim()) || looksLikeJsonLog(line)) {
      block.push(line);
    } else {
      flush();
      output.push(line);
    }
  }
  flush();
  return output.join("\n");
}

function looksLikeJsonLog(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("{") && trimmed.endsWith("}") && /"(?:level|msg|message|event|ts|timestamp)"/.test(trimmed);
}

function dedupeParagraphs(content: string): string {
  const paragraphs = content.split(/\n{2,}/);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const paragraph of paragraphs) {
    const key = paragraph.trim().toLowerCase();
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(paragraph.trim());
  }
  return kept.join("\n\n");
}

function dedupeMessages(messages: ChatMessage[]): ChatMessage[] {
  const kept: ChatMessage[] = [];
  for (const message of messages) {
    const prev = kept.at(-1);
    if (
      prev &&
      prev.role === message.role &&
      typeof prev.content === "string" &&
      typeof message.content === "string" &&
      prev.content.trim() === message.content.trim() &&
      !message.tool_calls &&
      !prev.tool_calls
    ) {
      continue;
    }
    kept.push({ ...message });
  }

  const seenSystem = new Set<string>();
  return kept.filter((message) => {
    if (message.role !== "system" || typeof message.content !== "string") return true;
    const key = message.content.trim();
    if (seenSystem.has(key)) return false;
    seenSystem.add(key);
    return true;
  });
}

function collapseWhitespace(content: string): string {
  return content
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function summarizeVerboseHistory(content: string): string {
  if (content.length < 1200) return content;
  const head = content.slice(0, 400).trim();
  const tail = content.slice(-400).trim();
  return `${head}\n\n[context summarized: ${content.length} chars kept as head+tail]\n\n${tail}`;
}

function isEmptyMessage(message: ChatMessage): boolean {
  if (message.tool_calls || message.tool_call_id) return false;
  if (typeof message.content !== "string") return message.content == null;
  return message.content.trim().length === 0;
}
