import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildMagicPacket,
  handleWakeOnLanInvoke,
  normalizeMac,
  readWakeOnLanTargets,
  resolveWakeOnLanAuditPath,
  WAKE_ON_LAN_COMMAND,
} from "./wake-on-lan.js";

function makeEnv(extras: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) {
      base[key] = value;
    }
  }
  return base;
}

describe("wake-on-lan magic packet", () => {
  it("builds a 102-byte packet with 6×0xFF preamble + 16 MAC copies", () => {
    const macHex = "aabbccddeeff";
    const packet = buildMagicPacket(macHex);
    expect(packet.length).toBe(102);
    expect(packet.subarray(0, 6).toString("hex")).toBe("ffffffffffff");
    for (let i = 0; i < 16; i += 1) {
      expect(packet.subarray(6 + i * 6, 12 + i * 6).toString("hex")).toBe(macHex);
    }
  });

  it("rejects non-12-hex MACs", () => {
    expect(() => buildMagicPacket("aa")).toThrow(/INVALID_REQUEST/);
    expect(() => buildMagicPacket("ZZBBCCDDEEFF")).toThrow(/INVALID_REQUEST/);
  });
});

describe("normalizeMac", () => {
  it("normalizes colon/dash MACs to lowercase hex", () => {
    expect(normalizeMac("AA:BB:CC:DD:EE:FF")).toBe("aabbccddeeff");
    expect(normalizeMac("aa-bb-cc-dd-ee-ff")).toBe("aabbccddeeff");
    expect(normalizeMac("AABB.CCDD.EEFF")).toBe("aabbccddeeff");
  });
  it("returns null for invalid MACs", () => {
    expect(normalizeMac("zzzzzzzzzzzz")).toBeNull();
    expect(normalizeMac("AA:BB")).toBeNull();
  });
});

describe("readWakeOnLanTargets", () => {
  it("returns ok=false when no targets configured", () => {
    const result = readWakeOnLanTargets(makeEnv());
    expect(result.ok).toBe(false);
  });

  it("loads inline JSON map and defaults port to 9 + broadcast to 255.255.255.255", () => {
    const env = makeEnv({
      OPENCLAW_NODE_WOL_TARGETS_JSON: JSON.stringify({
        "home-pc": { mac: "AA:BB:CC:DD:EE:FF" },
      }),
    });
    const result = readWakeOnLanTargets(env);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const target = result.targets.get("home-pc");
    expect(target?.macHex).toBe("aabbccddeeff");
    expect(target?.broadcast).toBe("255.255.255.255");
    expect(target?.port).toBe(9);
  });

  it("rejects invalid alias characters", () => {
    const env = makeEnv({
      OPENCLAW_NODE_WOL_TARGETS_JSON: JSON.stringify({
        "bad alias!": { mac: "AA:BB:CC:DD:EE:FF" },
      }),
    });
    const result = readWakeOnLanTargets(env);
    expect(result.ok).toBe(false);
  });

  it("rejects invalid MAC in target", () => {
    const env = makeEnv({
      OPENCLAW_NODE_WOL_TARGETS_JSON: JSON.stringify({
        "home-pc": { mac: "not-a-mac" },
      }),
    });
    const result = readWakeOnLanTargets(env);
    expect(result.ok).toBe(false);
  });

  it("rejects invalid port", () => {
    const env = makeEnv({
      OPENCLAW_NODE_WOL_TARGETS_JSON: JSON.stringify({
        "home-pc": { mac: "AA:BB:CC:DD:EE:FF", port: 0 },
      }),
    });
    const result = readWakeOnLanTargets(env);
    expect(result.ok).toBe(false);
  });
});

describe("resolveWakeOnLanAuditPath", () => {
  it("honors OPENCLAW_NODE_WOL_AUDIT_FILE override", () => {
    const env = makeEnv({ OPENCLAW_NODE_WOL_AUDIT_FILE: "/tmp/wol.jsonl" });
    expect(resolveWakeOnLanAuditPath(env)).toBe("/tmp/wol.jsonl");
  });
});

describe("handleWakeOnLanInvoke", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wol-test-"));
  });
  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("dispatches alias-resolved magic packet via injected sendPacket", async () => {
    const sendCalls: Array<{ packet: Buffer; port: number; address: string }> = [];
    const auditCalls: Array<Record<string, unknown>> = [];
    const sendPacket = async (params: { packet: Buffer; port: number; address: string }) => {
      sendCalls.push(params);
    };
    const appendAudit = async ({ payload }: { payload: Record<string, unknown> }) => {
      auditCalls.push(payload);
    };
    const env = makeEnv({
      OPENCLAW_NODE_WOL_TARGETS_JSON: JSON.stringify({
        "home-pc": { mac: "AA:BB:CC:DD:EE:FF", broadcast: "192.168.1.255", port: 9 },
      }),
    });
    const result = await handleWakeOnLanInvoke(JSON.stringify({ alias: "home-pc" }), {
      env,
      sendPacket,
      appendAudit,
      now: () => new Date("2026-05-17T00:00:00.000Z"),
    });
    expect(result).toEqual({
      ok: true,
      alias: "home-pc",
      broadcast: "192.168.1.255",
      port: 9,
      ts: "2026-05-17T00:00:00.000Z",
    });
    expect(sendCalls).toHaveLength(1);
    const call = sendCalls[0]!;
    expect(call.address).toBe("192.168.1.255");
    expect(call.port).toBe(9);
    expect(call.packet.length).toBe(102);
    expect(call.packet.subarray(0, 6).toString("hex")).toBe("ffffffffffff");
    expect(auditCalls).toHaveLength(1);
    expect(auditCalls[0]).toMatchObject({
      command: WAKE_ON_LAN_COMMAND,
      alias: "home-pc",
      ok: true,
      broadcast: "192.168.1.255",
      port: 9,
    });
    expect(auditCalls[0]?.mac).toBeUndefined();
  });

  it("rejects unconfigured alias and writes failure audit", async () => {
    const sendCalls: number[] = [];
    const auditCalls: Array<Record<string, unknown>> = [];
    const sendPacket = async () => {
      sendCalls.push(1);
    };
    const appendAudit = async ({ payload }: { payload: Record<string, unknown> }) => {
      auditCalls.push(payload);
    };
    const env = makeEnv({ OPENCLAW_NODE_WOL_TARGETS_JSON: "{}" });
    await expect(
      handleWakeOnLanInvoke(JSON.stringify({ alias: "ghost" }), {
        env,
        sendPacket,
        appendAudit,
        now: () => new Date(),
      }),
    ).rejects.toThrow(/not configured/);
    expect(sendCalls).toHaveLength(0);
    expect(auditCalls.at(-1)).toMatchObject({ ok: false, reason: "alias not configured" });
  });

  it("rejects missing/invalid alias param without consulting targets", async () => {
    let loadCalls = 0;
    let sendCalls = 0;
    await expect(
      handleWakeOnLanInvoke(JSON.stringify({}), {
        env: makeEnv(),
        loadTargets: () => {
          loadCalls += 1;
          return { ok: true as const, targets: new Map() };
        },
        sendPacket: async () => {
          sendCalls += 1;
        },
        appendAudit: async () => {},
      }),
    ).rejects.toThrow(/alias required/);
    expect(loadCalls).toBe(0);
    expect(sendCalls).toBe(0);
  });

  it("rejects malformed alias characters", async () => {
    await expect(
      handleWakeOnLanInvoke(JSON.stringify({ alias: "bad alias" }), {
        env: makeEnv(),
        sendPacket: async () => {},
        appendAudit: async () => {},
      }),
    ).rejects.toThrow(/alias required/);
  });

  it("propagates send failure but still records audit", async () => {
    const auditCalls: Array<Record<string, unknown>> = [];
    const appendAudit = async ({ payload }: { payload: Record<string, unknown> }) => {
      auditCalls.push(payload);
    };
    const env = makeEnv({
      OPENCLAW_NODE_WOL_TARGETS_JSON: JSON.stringify({
        "home-pc": { mac: "AA:BB:CC:DD:EE:FF" },
      }),
    });
    await expect(
      handleWakeOnLanInvoke(JSON.stringify({ alias: "home-pc" }), {
        env,
        sendPacket: async () => {
          throw new Error("EADDRINUSE");
        },
        appendAudit,
      }),
    ).rejects.toThrow(/EADDRINUSE/);
    const last = auditCalls.at(-1);
    expect(last).toMatchObject({ ok: false });
    expect(String(last?.reason ?? "")).toContain("send failed");
  });

  it("appends jsonl entry when using default audit writer", async () => {
    const auditFile = path.join(tmpDir, "audit", "wake-on-lan.jsonl");
    const env = makeEnv({
      OPENCLAW_NODE_WOL_AUDIT_FILE: auditFile,
      OPENCLAW_NODE_WOL_TARGETS_JSON: JSON.stringify({
        "home-pc": { mac: "AA:BB:CC:DD:EE:FF" },
      }),
    });
    await handleWakeOnLanInvoke(JSON.stringify({ alias: "home-pc" }), {
      env,
      sendPacket: async () => {},
      now: () => new Date("2026-05-17T00:00:00.000Z"),
    });
    const contents = fs.readFileSync(auditFile, "utf8").trim().split("\n");
    expect(contents).toHaveLength(1);
    const entry = JSON.parse(contents[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      command: WAKE_ON_LAN_COMMAND,
      alias: "home-pc",
      ok: true,
    });
    expect(entry.mac).toBeUndefined();
  });
});
