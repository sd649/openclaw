import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __internalsForTest,
  appendTelegramInboundToVault,
  isDigitalTwinVaultSinkEnabled,
  redactSecretsOnly,
} from "./digital-twin-vault-sink.js";

const tempDirs: string[] = [];

async function makeVaultDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-twin-vault-sink-"));
  tempDirs.push(dir);
  return dir;
}

async function readFile(filePath: string): Promise<string> {
  return await fs.readFile(filePath, "utf8");
}

beforeEach(() => {
  delete process.env.OPENCLAW_DIGITAL_TWIN_VAULT_DIR;
});

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
  delete process.env.OPENCLAW_DIGITAL_TWIN_VAULT_DIR;
});

describe("isDigitalTwinVaultSinkEnabled", () => {
  it("returns false when env var is unset", () => {
    expect(isDigitalTwinVaultSinkEnabled({})).toBe(false);
  });

  it("returns true when env var is set to a non-empty path", () => {
    expect(
      isDigitalTwinVaultSinkEnabled({ OPENCLAW_DIGITAL_TWIN_VAULT_DIR: "/tmp/vault" }),
    ).toBe(true);
  });

  it("returns false when env var is whitespace only", () => {
    expect(isDigitalTwinVaultSinkEnabled({ OPENCLAW_DIGITAL_TWIN_VAULT_DIR: "   " })).toBe(false);
  });
});

describe("redactSecretsOnly", () => {
  it("masks Telegram bot token", () => {
    const out = redactSecretsOnly("token=8443902917:AAH-MASKEDFAKEFAKEFAKEFAKEFAKEFAKEF1");
    expect(out).not.toContain("AAH-MASKEDFAKEFAKEFAKEFAKEFAKEFAKEF1");
    expect(out).toContain("[redact]");
  });

  it("masks Bearer tokens", () => {
    const out = redactSecretsOnly("Authorization: Bearer abc123def456ghi789jkl012mno");
    expect(out).not.toContain("abc123def456ghi789jkl012mno");
    expect(out).toContain("[redact]");
  });

  it("masks AWS access key id", () => {
    const out = redactSecretsOnly("AKIAIOSFODNN7EXAMPLE is the test value");
    expect(out).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(out).toContain("[redact]");
  });

  it("masks GitHub personal access tokens", () => {
    const out = redactSecretsOnly("export GH=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(out).not.toContain("ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(out).toContain("[redact]");
  });

  it("masks Anthropic-style sk- keys", () => {
    const out = redactSecretsOnly("ANTHROPIC_API_KEY=sk-ant-api03-AAAA1111AAAA1111AAAA1111");
    expect(out).not.toContain("sk-ant-api03-AAAA1111AAAA1111AAAA1111");
    expect(out).toContain("[redact]");
  });

  it("masks generic api_key= patterns while keeping the key=", () => {
    const out = redactSecretsOnly('api_key="abcd1234abcd1234abcd1234"');
    expect(out).toMatch(/api_key\s*=\s*\[redact\]/);
  });

  it("leaves emails and phone numbers intact (user decided: token-only)", () => {
    const out = redactSecretsOnly("Contact: user@example.com or +82-10-1234-5678");
    expect(out).toContain("user@example.com");
    expect(out).toContain("+82-10-1234-5678");
  });

  it("leaves normal prose untouched", () => {
    const out = redactSecretsOnly("hello world this is a normal message");
    expect(out).toBe("hello world this is a normal message");
  });
});

describe("appendTelegramInboundToVault", () => {
  it("returns disabled status when env var is unset and no override given", async () => {
    const result = await appendTelegramInboundToVault({
      text: "hello",
      chatId: 1,
      messageId: 1,
    });
    expect(result.status).toBe("disabled");
  });

  it("creates the chat file with frontmatter on first message", async () => {
    const vaultDir = await makeVaultDir();
    const result = await appendTelegramInboundToVault(
      {
        text: "first message",
        chatId: 12345,
        messageId: 1,
        senderName: "alice",
        receivedAtMs: Date.parse("2026-05-17T12:34:56Z"),
      },
      { vaultDir, sweepRandom: () => 1 },
    );
    expect(result.status).toBe("appended");
    if (result.status !== "appended") {
      return;
    }
    const content = await readFile(result.filePath);
    expect(content).toContain("pageType: source");
    expect(content).toContain("id: source.telegram.2026-05-17.12345");
    expect(content).toContain("status: raw");
    expect(content).toContain("<!-- msg:1 -->");
    expect(content).toContain("### 12:34:56 UTC — alice");
    expect(content).toContain("first message");
  });

  it("appends subsequent messages without recreating frontmatter", async () => {
    const vaultDir = await makeVaultDir();
    await appendTelegramInboundToVault(
      {
        text: "first",
        chatId: 1,
        messageId: 1,
        receivedAtMs: Date.parse("2026-05-17T00:00:00Z"),
      },
      { vaultDir, sweepRandom: () => 1 },
    );
    const second = await appendTelegramInboundToVault(
      {
        text: "second",
        chatId: 1,
        messageId: 2,
        receivedAtMs: Date.parse("2026-05-17T00:01:00Z"),
      },
      { vaultDir, sweepRandom: () => 1 },
    );
    expect(second.status).toBe("appended");
    if (second.status !== "appended") {
      return;
    }
    const content = await readFile(second.filePath);
    const frontmatterCount = (content.match(/^---$/gm) ?? []).length;
    expect(frontmatterCount).toBe(2); // open + close of one frontmatter block
    expect(content).toContain("<!-- msg:1 -->");
    expect(content).toContain("<!-- msg:2 -->");
  });

  it("dedups identical message_id", async () => {
    const vaultDir = await makeVaultDir();
    await appendTelegramInboundToVault(
      { text: "first", chatId: 1, messageId: 42, receivedAtMs: Date.parse("2026-05-17T00:00:00Z") },
      { vaultDir, sweepRandom: () => 1 },
    );
    const duplicate = await appendTelegramInboundToVault(
      { text: "first", chatId: 1, messageId: 42, receivedAtMs: Date.parse("2026-05-17T00:00:00Z") },
      { vaultDir, sweepRandom: () => 1 },
    );
    expect(duplicate.status).toBe("deduped");
  });

  it("skips messages containing /secret or [redact]", async () => {
    const vaultDir = await makeVaultDir();
    const a = await appendTelegramInboundToVault(
      { text: "this contains /secret marker", chatId: 1, messageId: 1 },
      { vaultDir, sweepRandom: () => 1 },
    );
    expect(a.status).toBe("skipped-marker");
    const b = await appendTelegramInboundToVault(
      { text: "this contains [redact] marker", chatId: 1, messageId: 2 },
      { vaultDir, sweepRandom: () => 1 },
    );
    expect(b.status).toBe("skipped-marker");
  });

  it("skips empty / whitespace-only messages", async () => {
    const vaultDir = await makeVaultDir();
    const result = await appendTelegramInboundToVault(
      { text: "   ", chatId: 1, messageId: 1 },
      { vaultDir, sweepRandom: () => 1 },
    );
    expect(result.status).toBe("skipped-empty");
  });

  it("applies redaction to appended content", async () => {
    const vaultDir = await makeVaultDir();
    const result = await appendTelegramInboundToVault(
      {
        text: "leak: api_key=abcd1234abcd1234abcd1234 ok",
        chatId: 1,
        messageId: 1,
      },
      { vaultDir, sweepRandom: () => 1 },
    );
    expect(result.status).toBe("appended");
    if (result.status !== "appended") {
      return;
    }
    const content = await readFile(result.filePath);
    expect(content).not.toContain("abcd1234abcd1234abcd1234");
    expect(content).toMatch(/api_key\s*=\s*\[redact\]/);
  });

  it("places messages into per-chat subdirectories keyed by chat id", async () => {
    const vaultDir = await makeVaultDir();
    const chatA = await appendTelegramInboundToVault(
      { text: "A", chatId: -100123, messageId: 1, receivedAtMs: Date.parse("2026-05-17T00:00:00Z") },
      { vaultDir, sweepRandom: () => 1 },
    );
    const chatB = await appendTelegramInboundToVault(
      { text: "B", chatId: 999, messageId: 1, receivedAtMs: Date.parse("2026-05-17T00:00:00Z") },
      { vaultDir, sweepRandom: () => 1 },
    );
    expect(chatA.status).toBe("appended");
    expect(chatB.status).toBe("appended");
    if (chatA.status !== "appended" || chatB.status !== "appended") {
      return;
    }
    expect(chatA.filePath).toContain(path.join("sources", "telegram", "-100123"));
    expect(chatB.filePath).toContain(path.join("sources", "telegram", "999"));
    expect(chatA.filePath).not.toBe(chatB.filePath);
  });
});

describe("retention sweep", () => {
  it("removes raw md files older than RETENTION_DAYS", async () => {
    const vaultDir = await makeVaultDir();
    const chatDir = path.join(vaultDir, "sources", "telegram", "1");
    await fs.mkdir(chatDir, { recursive: true });
    const oldIso = "2024-01-01";
    const recentIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await fs.writeFile(path.join(chatDir, `${oldIso}.md`), "old", "utf8");
    await fs.writeFile(path.join(chatDir, `${recentIso}.md`), "recent", "utf8");

    await __internalsForTest.sweepRetention(vaultDir);

    const remaining = await fs.readdir(chatDir);
    expect(remaining).not.toContain(`${oldIso}.md`);
    expect(remaining).toContain(`${recentIso}.md`);
  });

  it("triggers when sweepRandom rolls below the probability threshold", async () => {
    const vaultDir = await makeVaultDir();
    const chatDir = path.join(vaultDir, "sources", "telegram", "1");
    await fs.mkdir(chatDir, { recursive: true });
    await fs.writeFile(path.join(chatDir, "2024-01-01.md"), "old", "utf8");

    const result = await appendTelegramInboundToVault(
      {
        text: "trigger sweep",
        chatId: 1,
        messageId: 9999,
        receivedAtMs: Date.parse("2026-05-17T00:00:00Z"),
      },
      { vaultDir, sweepRandom: () => 0 }, // always sweep
    );
    expect(result.status).toBe("appended");

    // Sweep is fire-and-forget — give the event loop a tick to run unlink.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const remaining = await fs.readdir(chatDir);
    expect(remaining).not.toContain("2024-01-01.md");
  });
});
