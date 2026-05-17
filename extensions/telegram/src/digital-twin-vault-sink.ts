import fs from "node:fs/promises";
import path from "node:path";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";

const log = createSubsystemLogger("telegram/digital-twin-vault-sink");

/**
 * Personal-operations sink that copies inbound Telegram messages into the
 * private Digital-twins vault. This file is intentionally separable from the
 * upstream Telegram extension internals — the only call site in
 * `bot-handlers.runtime.ts` is a fire-and-forget invocation guarded by the
 * `OPENCLAW_DIGITAL_TWIN_VAULT_DIR` env var. With the env var unset the sink
 * is a no-op and the channel adapter behaves exactly like upstream.
 *
 * Decisions baked in (2026-05-17 user decisions on the vault pipeline):
 *  - redaction: token/key only (secrets), no PII masking
 *  - retention: 90 days for raw `sources/telegram/**`
 *  - trigger: in-process hook (this file is the hook)
 *  - claude-code conversations: separate sink, see `tools/claude-code-vault-sink.mjs`
 */

const VAULT_DIR_ENV = "OPENCLAW_DIGITAL_TWIN_VAULT_DIR";
const RETENTION_DAYS = 90;
const RETENTION_SWEEP_PROBABILITY = 0.02; // ~1 sweep per 50 inbound messages
const SKIP_MARKERS = ["[redact]", "[REDACT]", "/secret"] as const;

const TOKEN_REDACTION_PATTERNS: RegExp[] = [
  // Telegram bot token: <digits>:<35-char base64-ish>
  /\b\d{8,12}:[A-Za-z0-9_-]{30,40}\b/g,
  // Generic "Bearer <opaque>" / "Authorization: Bearer ..."
  /Bearer\s+[A-Za-z0-9._\-+/=]{16,}/gi,
  // AWS access key id
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // AWS secret access key (40 base64-ish chars after a key id) — coarse
  /\b[A-Za-z0-9/+=]{40}\b(?=[^A-Za-z0-9/+=]|$)/g,
  // GitHub personal access tokens
  /\bghp_[A-Za-z0-9]{30,}\b/g,
  /\bgho_[A-Za-z0-9]{30,}\b/g,
  /\bghs_[A-Za-z0-9]{30,}\b/g,
  /\bghu_[A-Za-z0-9]{30,}\b/g,
  /\bghr_[A-Za-z0-9]{30,}\b/g,
  // Anthropic / OpenAI-style sk- keys
  /\bsk-[A-Za-z0-9_\-]{20,}\b/g,
  // Generic 32+ hex token labelled with key/token/secret near it
  /(\b(?:api[_-]?key|token|secret|password)\s*[=:]\s*)["']?([A-Za-z0-9_\-+/=]{16,})["']?/gi,
];

export type DigitalTwinVaultSinkInput = {
  text: string;
  /** Telegram chat id (numeric or string — coerced to string). */
  chatId: string | number;
  /** Telegram message_id used for the dedup anchor. */
  messageId: number;
  /** Optional message thread id (forum topics). */
  threadId?: number;
  /** Display name of the sender, redacted if missing. */
  senderName?: string;
  /** Account id (multi-account Telegram). */
  accountId?: string;
  /** Wall-clock receipt time (ms). */
  receivedAtMs?: number;
};

export function isDigitalTwinVaultSinkEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[VAULT_DIR_ENV];
  return typeof value === "string" && value.trim().length > 0;
}

export function resolveDigitalTwinVaultDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env[VAULT_DIR_ENV];
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Mask secrets (tokens / API keys / bearer tokens / AWS credentials / etc.)
 * inside a raw message. Per the 2026-05-17 redaction decision, PII like
 * emails and phone numbers are left intact — this is a private vault.
 */
export function redactSecretsOnly(text: string): string {
  let out = text;
  for (const pattern of TOKEN_REDACTION_PATTERNS) {
    out = out.replace(pattern, (_match, prefix?: string) => {
      if (typeof prefix === "string") {
        return `${prefix}[redact]`;
      }
      return "[redact]";
    });
  }
  return out;
}

function hasSkipMarker(text: string): boolean {
  for (const marker of SKIP_MARKERS) {
    if (text.includes(marker)) {
      return true;
    }
  }
  return false;
}

function formatTimestamp(receivedAtMs: number): { isoDate: string; hms: string } {
  const date = new Date(receivedAtMs);
  const pad = (n: number) => n.toString().padStart(2, "0");
  const isoDate = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  const hms = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} UTC`;
  return { isoDate, hms };
}

function sanitizeChatIdForPath(rawChatId: string | number): string {
  const asString = String(rawChatId);
  // Telegram chat ids are signed integers; drop the sign for a stable filename.
  return asString.replace(/[^A-Za-z0-9_\-]/g, "_");
}

function buildVaultEntryMarkdown(params: {
  hms: string;
  senderName?: string;
  text: string;
  messageId: number;
  threadId?: number;
}): string {
  const senderLabel = params.senderName?.trim() || "(unknown sender)";
  const threadLabel = params.threadId ? ` · thread:${params.threadId}` : "";
  const header = `### ${params.hms} — ${senderLabel}${threadLabel}`;
  const anchor = `<!-- msg:${params.messageId} -->`;
  return `${anchor}\n${header}\n\n${params.text}\n`;
}

async function ensureChatFileHeader(filePath: string, chatId: string, isoDate: string): Promise<void> {
  try {
    await fs.access(filePath);
    return;
  } catch {
    // Need to create the file with a frontmatter + day header.
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const sourceId = `source.telegram.${isoDate}.${sanitizeChatIdForPath(chatId)}`;
  const frontmatter = [
    "---",
    "pageType: source",
    `id: ${sourceId}`,
    `title: Telegram raw — ${chatId} — ${isoDate}`,
    "status: raw",
    `updatedAt: ${isoDate}`,
    "---",
    "",
    `# Telegram raw — chat ${chatId} — ${isoDate}`,
    "",
    `> Auto-generated by digital-twin-vault-sink. Raw redacted (secret/key only).`,
    `> Retention: ${RETENTION_DAYS} days. Do not edit by hand — manage via the sink.`,
    "",
    "",
  ].join("\n");
  await fs.writeFile(filePath, frontmatter, { encoding: "utf8" });
}

async function hasMessageAnchor(filePath: string, messageId: number): Promise<boolean> {
  try {
    const content = await fs.readFile(filePath, "utf8");
    return content.includes(`<!-- msg:${messageId} -->`);
  } catch {
    return false;
  }
}

async function sweepRetention(vaultDir: string): Promise<void> {
  const telegramDir = path.join(vaultDir, "sources", "telegram");
  let chatDirs: string[];
  try {
    chatDirs = await fs.readdir(telegramDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const chatDir of chatDirs) {
    const fullChatDir = path.join(telegramDir, chatDir);
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(fullChatDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) {
      continue;
    }
    let entries: string[];
    try {
      entries = await fs.readdir(fullChatDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".md")) {
        continue;
      }
      const fileMatch = entry.match(/^(\d{4}-\d{2}-\d{2})\.md$/);
      if (!fileMatch) {
        continue;
      }
      const isoDate = fileMatch[1];
      if (!isoDate) {
        continue;
      }
      const parsed = Date.parse(`${isoDate}T00:00:00Z`);
      if (Number.isNaN(parsed) || parsed >= cutoff) {
        continue;
      }
      const fullPath = path.join(fullChatDir, entry);
      try {
        await fs.unlink(fullPath);
        log.info?.(
          `digital-twin-vault-sink: pruned ${path.relative(vaultDir, fullPath)} (older than ${RETENTION_DAYS} days)`,
        );
      } catch (err) {
        log.warn?.(
          `digital-twin-vault-sink: failed to prune ${fullPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
}

export type AppendInboundResult =
  | { status: "appended"; filePath: string }
  | { status: "deduped"; filePath: string }
  | { status: "skipped-marker" }
  | { status: "skipped-empty" }
  | { status: "disabled" }
  | { status: "failed"; reason: string };

export async function appendTelegramInboundToVault(
  input: DigitalTwinVaultSinkInput,
  opts?: { vaultDir?: string; now?: () => number; sweepRandom?: () => number },
): Promise<AppendInboundResult> {
  const vaultDir = opts?.vaultDir ?? resolveDigitalTwinVaultDir();
  if (!vaultDir) {
    return { status: "disabled" };
  }
  const text = (input.text ?? "").trim();
  if (text.length === 0) {
    return { status: "skipped-empty" };
  }
  if (hasSkipMarker(text)) {
    return { status: "skipped-marker" };
  }
  const receivedAtMs = input.receivedAtMs ?? opts?.now?.() ?? Date.now();
  const { isoDate, hms } = formatTimestamp(receivedAtMs);
  const chatId = String(input.chatId);
  const fileName = `${isoDate}.md`;
  const filePath = path.join(
    vaultDir,
    "sources",
    "telegram",
    sanitizeChatIdForPath(chatId),
    fileName,
  );
  try {
    await ensureChatFileHeader(filePath, chatId, isoDate);
    if (await hasMessageAnchor(filePath, input.messageId)) {
      return { status: "deduped", filePath };
    }
    const redacted = redactSecretsOnly(text);
    const entry = buildVaultEntryMarkdown({
      hms,
      ...(input.senderName ? { senderName: input.senderName } : {}),
      text: redacted,
      messageId: input.messageId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
    });
    await fs.appendFile(filePath, `\n${entry}`, { encoding: "utf8" });

    // Lazy retention: probabilistic sweep so the sink doesn't pay the cost on
    // every message but stays self-maintaining without a cron.
    const sweepRoll = opts?.sweepRandom?.() ?? Math.random();
    if (sweepRoll < RETENTION_SWEEP_PROBABILITY) {
      // Fire-and-forget — sweep errors must not affect the inbound path.
      void sweepRetention(vaultDir).catch((err) => {
        log.warn?.(
          `digital-twin-vault-sink: retention sweep failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    return { status: "appended", filePath };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn?.(`digital-twin-vault-sink: append failed (${reason})`);
    return { status: "failed", reason };
  }
}

// Re-exports used by the test harness — keep the surface deliberately narrow.
export const __internalsForTest = {
  TOKEN_REDACTION_PATTERNS,
  SKIP_MARKERS,
  RETENTION_DAYS,
  sanitizeChatIdForPath,
  buildVaultEntryMarkdown,
  sweepRetention,
};
