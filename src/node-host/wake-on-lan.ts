import dgram from "node:dgram";
import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";

export const WAKE_ON_LAN_COMMAND = "network.wol";
const DEFAULT_BROADCAST = "255.255.255.255";
const DEFAULT_PORT = 9;
const MAC_HEX_LENGTH = 12;
const MAGIC_PACKET_LENGTH = 6 + 16 * 6;
const ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/i;

type WakeOnLanTargetInput = {
  mac?: unknown;
  broadcast?: unknown;
  port?: unknown;
};

type WakeOnLanTargetsFile = Record<string, WakeOnLanTargetInput>;

export type WakeOnLanTarget = {
  alias: string;
  macHex: string;
  broadcast: string;
  port: number;
};

export type WakeOnLanInvokeParams = {
  alias?: unknown;
};

export type WakeOnLanInvokeResult = {
  ok: boolean;
  alias: string;
  broadcast: string;
  port: number;
  ts: string;
};

export type WakeOnLanLoadResult =
  | { ok: true; targets: Map<string, WakeOnLanTarget> }
  | { ok: false; reason: string };

type DgramSendFn = (params: {
  packet: Buffer;
  port: number;
  address: string;
}) => Promise<void>;

type AuditAppendFn = (params: {
  payload: Record<string, unknown>;
}) => Promise<void>;

export type WakeOnLanHandlerDeps = {
  loadTargets?: (env: NodeJS.ProcessEnv) => WakeOnLanLoadResult;
  sendPacket?: DgramSendFn;
  appendAudit?: AuditAppendFn;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
};

// `OPENCLAW_NODE_WOL_TARGETS_JSON` is intended for tests and embedded configs
// where the entire map is held in env directly. `OPENCLAW_NODE_WOL_TARGETS_FILE`
// points at a JSON file owned by the node-host operator (MAC stays on-disk).
function readTargetsRaw(env: NodeJS.ProcessEnv): WakeOnLanLoadResult {
  const inline = env.OPENCLAW_NODE_WOL_TARGETS_JSON?.trim();
  if (inline) {
    try {
      const parsed: unknown = JSON.parse(inline);
      return coerceTargetsFile(parsed);
    } catch (err) {
      return { ok: false, reason: `targets JSON parse error: ${String(err)}` };
    }
  }
  const filePath = env.OPENCLAW_NODE_WOL_TARGETS_FILE?.trim();
  if (!filePath) {
    return { ok: false, reason: "no WOL targets configured" };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return { ok: false, reason: `targets file unreadable: ${String(err)}` };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return coerceTargetsFile(parsed);
  } catch (err) {
    return { ok: false, reason: `targets file parse error: ${String(err)}` };
  }
}

function coerceTargetsFile(value: unknown): WakeOnLanLoadResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "targets must be an object map" };
  }
  const raw = value as WakeOnLanTargetsFile;
  const targets = new Map<string, WakeOnLanTarget>();
  for (const [aliasRaw, entry] of Object.entries(raw)) {
    const alias = aliasRaw.trim();
    if (!alias) {
      return { ok: false, reason: "alias must be non-empty" };
    }
    if (!ALIAS_PATTERN.test(alias)) {
      return { ok: false, reason: `alias '${alias}' contains invalid characters` };
    }
    const macInput = typeof entry?.mac === "string" ? entry.mac : "";
    const macHex = normalizeMac(macInput);
    if (!macHex) {
      return { ok: false, reason: `target '${alias}' has invalid mac` };
    }
    const broadcast = typeof entry.broadcast === "string" ? entry.broadcast.trim() : "";
    const port = typeof entry.port === "number" ? Math.floor(entry.port) : DEFAULT_PORT;
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      return { ok: false, reason: `target '${alias}' has invalid port` };
    }
    targets.set(alias.toLowerCase(), {
      alias: alias.toLowerCase(),
      macHex,
      broadcast: broadcast || DEFAULT_BROADCAST,
      port,
    });
  }
  return { ok: true, targets };
}

export function normalizeMac(value: string): string | null {
  const cleaned = value.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
  if (cleaned.length !== MAC_HEX_LENGTH) {
    return null;
  }
  return cleaned;
}

export function buildMagicPacket(macHex: string): Buffer {
  if (macHex.length !== MAC_HEX_LENGTH || !/^[0-9a-f]+$/.test(macHex)) {
    throw new Error("INVALID_REQUEST: macHex must be 12 lowercase hex chars");
  }
  const macBytes = Buffer.from(macHex, "hex");
  const packet = Buffer.alloc(MAGIC_PACKET_LENGTH);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    macBytes.copy(packet, 6 + i * macBytes.length);
  }
  return packet;
}

function defaultSendPacket(): DgramSendFn {
  return async ({ packet, port, address }) =>
    await new Promise<void>((resolve, reject) => {
      const socket = dgram.createSocket({ type: "udp4" });
      const cleanup = (err?: Error | null) => {
        try {
          socket.close();
        } catch {
          // ignore
        }
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };
      socket.once("error", (err) => cleanup(err));
      socket.bind(0, () => {
        try {
          socket.setBroadcast(true);
          socket.send(packet, 0, packet.length, port, address, (err) => cleanup(err));
        } catch (err) {
          cleanup(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
}

export function resolveWakeOnLanAuditPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OPENCLAW_NODE_WOL_AUDIT_FILE?.trim();
  if (override) {
    return override;
  }
  const stateDir = resolveStateDir(env);
  return path.join(stateDir, "audit", "wake-on-lan.jsonl");
}

function defaultAppendAudit(env: NodeJS.ProcessEnv): AuditAppendFn {
  return async ({ payload }) => {
    const filePath = resolveWakeOnLanAuditPath(env);
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.appendFile(filePath, `${JSON.stringify(payload)}\n`, "utf8");
  };
}

export function readWakeOnLanTargets(env: NodeJS.ProcessEnv): WakeOnLanLoadResult {
  return readTargetsRaw(env);
}

function readAliasParam(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const alias = value.trim().toLowerCase();
  if (!alias || !ALIAS_PATTERN.test(alias)) {
    return null;
  }
  return alias;
}

export async function handleWakeOnLanInvoke(
  paramsJSON: string | null | undefined,
  deps: WakeOnLanHandlerDeps = {},
): Promise<WakeOnLanInvokeResult> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  let parsed: unknown;
  try {
    parsed = paramsJSON ? JSON.parse(paramsJSON) : {};
  } catch (err) {
    throw new Error(`INVALID_REQUEST: paramsJSON malformed: ${String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("INVALID_REQUEST: params must be an object");
  }
  const params = parsed as WakeOnLanInvokeParams;
  const alias = readAliasParam(params.alias);
  if (!alias) {
    throw new Error("INVALID_REQUEST: alias required (string, [a-z0-9_-], 1-63 chars)");
  }
  const loaded = (deps.loadTargets ?? readTargetsRaw)(env);
  const tsIso = now().toISOString();
  const appendAudit = deps.appendAudit ?? defaultAppendAudit(env);
  if (!loaded.ok) {
    await safeAppendAudit(appendAudit, {
      ts: tsIso,
      command: WAKE_ON_LAN_COMMAND,
      alias,
      ok: false,
      reason: loaded.reason,
    });
    throw new Error(`INVALID_REQUEST: ${loaded.reason}`);
  }
  const target = loaded.targets.get(alias);
  if (!target) {
    await safeAppendAudit(appendAudit, {
      ts: tsIso,
      command: WAKE_ON_LAN_COMMAND,
      alias,
      ok: false,
      reason: "alias not configured",
    });
    throw new Error(`INVALID_REQUEST: alias '${alias}' not configured`);
  }
  const send = deps.sendPacket ?? defaultSendPacket();
  const packet = buildMagicPacket(target.macHex);
  try {
    await send({ packet, port: target.port, address: target.broadcast });
  } catch (err) {
    await safeAppendAudit(appendAudit, {
      ts: tsIso,
      command: WAKE_ON_LAN_COMMAND,
      alias,
      ok: false,
      broadcast: target.broadcast,
      port: target.port,
      reason: `send failed: ${String(err)}`,
    });
    throw err instanceof Error ? err : new Error(String(err));
  }
  await safeAppendAudit(appendAudit, {
    ts: tsIso,
    command: WAKE_ON_LAN_COMMAND,
    alias,
    ok: true,
    broadcast: target.broadcast,
    port: target.port,
  });
  return {
    ok: true,
    alias,
    broadcast: target.broadcast,
    port: target.port,
    ts: tsIso,
  };
}

async function safeAppendAudit(
  append: AuditAppendFn,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await append({ payload });
  } catch {
    // audit append is best-effort; do not surface failures to caller.
  }
}
