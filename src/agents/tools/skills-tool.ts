import { Type } from "typebox";
import { getRuntimeConfig } from "../../config/config.js";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agent-scope.js";
import {
  installSkillFromClawHub,
  searchSkillsFromClawHub,
  type ClawHubSkillsLockfile,
  type InstallClawHubSkillResult,
} from "../skills-clawhub.js";
import {
  fetchClawHubSkillDetail,
  type ClawHubSkillDetail,
  type ClawHubSkillSearchResult,
} from "../../infra/clawhub.js";
import { buildWorkspaceSkillStatus, type SkillStatusEntry } from "../skills-status.js";
import { callGatewayTool } from "./gateway.js";
import {
  asToolParamsRecord,
  jsonResult,
  readNumberParam,
  readStringParam,
  ToolInputError,
  type AnyAgentTool,
} from "./common.js";

/**
 * Read-only skill discovery/inspection tool for agents.
 *
 * Actions:
 *  - `search`        : ClawHub registry search by query
 *  - `info`          : ClawHub skill detail fetch by slug
 *  - `list`          : list workspace-installed skills (eligible + blocked)
 *  - `check`         : workspace skill check (missing requirements / configChecks)
 *  - `install_request`: returns an approval plan only. **Does not** perform the
 *    install. A separate, gateway-side approval flow consumes the plan and
 *    triggers the actual `skills.install` call. This action is the read-only
 *    "I would like to install X" entry point — it never side-effects.
 *
 * The tool intentionally has no install execution path. Install execution
 * stays in `skills-install.ts` / `skills-clawhub.ts` and is reachable only via
 * the resolved `plugin.approval.request` flow described in the master plan
 * Phase 3.
 */
const SkillsToolSchema = Type.Object({
  action: Type.Union([
    Type.Literal("search"),
    Type.Literal("info"),
    Type.Literal("list"),
    Type.Literal("check"),
    Type.Literal("install_request"),
    Type.Literal("install"),
  ]),
  /** ClawHub query string for `search`. */
  query: Type.Optional(Type.String()),
  /** Result limit for `search`. */
  limit: Type.Optional(Type.Number()),
  /** Skill slug for `info`, `install_request`, and `install`. */
  slug: Type.Optional(Type.String()),
  /** Optional version override for `install_request` / `install`. */
  version: Type.Optional(Type.String()),
  /** Optional ClawHub baseUrl override (testing / private registries). */
  baseUrl: Type.Optional(Type.String()),
  /** Optional agent id override for `list`/`check`. */
  agentId: Type.Optional(Type.String()),
  /** One-line reason the agent wants this skill — included in approval prompt. */
  reason: Type.Optional(Type.String()),
});

type SkillsToolCreateOptions = {
  /** Workspace dir for `list`/`check` (defaults to runtime resolution). */
  workspaceDir?: string;
  /** Agent id default when caller doesn't pass one (for skill filters). */
  agentId?: string;
  /**
   * Override for the gateway callout used by the `install` action.
   * Tests inject a stub; production wiring leaves this undefined and
   * the tool calls the real `plugin.approval.request` channel.
   */
  callGateway?: CallGatewayToolFn;
};

type SkillsSearchResultEntry = {
  slug: string;
  displayName: string;
  summary?: string;
  version?: string;
  score: number;
  updatedAt?: number;
};

type SkillsListEntrySummary = {
  name: string;
  source: string;
  bundled: boolean;
  eligible: boolean;
  modelVisible: boolean;
  userInvocable: boolean;
  commandVisible: boolean;
  disabled: boolean;
  blockedByAllowlist: boolean;
  blockedByAgentFilter: boolean;
  missingCount: number;
  missingBins: string[];
  homepage?: string;
};

type SkillsCheckIssue = {
  name: string;
  reason: "missing-requirements" | "blocked" | "disabled" | "config-check";
  missingBins?: string[];
  blockedBy?: "allowlist" | "agent-filter";
  configCheckLabels?: string[];
};

type SkillsInstallRequestPlan = {
  pluginId: "openclaw.skills";
  toolName: "skills.install";
  slug: string;
  version?: string;
  baseUrl?: string;
  reason?: string;
  approval: {
    required: true;
    decisionMode: "allow-once";
    note: string;
  };
};

function trimToUndefined(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

async function executeSearchAction(
  params: Record<string, unknown>,
): Promise<SkillsSearchResultEntry[]> {
  const query = trimToUndefined(readStringParam(params, "query"));
  const limitRaw = readNumberParam(params, "limit", { integer: true });
  const limit =
    typeof limitRaw === "number" && limitRaw > 0 ? Math.min(limitRaw, 50) : undefined;
  const baseUrl = trimToUndefined(readStringParam(params, "baseUrl"));
  const results: ClawHubSkillSearchResult[] = await searchSkillsFromClawHub({
    query,
    limit,
    baseUrl,
  });
  return results.map((entry) => ({
    slug: entry.slug,
    displayName: entry.displayName,
    summary: entry.summary,
    version: entry.version,
    score: entry.score,
    updatedAt: entry.updatedAt,
  }));
}

async function executeInfoAction(
  params: Record<string, unknown>,
): Promise<ClawHubSkillDetail> {
  const slug = readStringParam(params, "slug", { required: true });
  const baseUrl = trimToUndefined(readStringParam(params, "baseUrl"));
  return await fetchClawHubSkillDetail({ slug, baseUrl });
}

function summarizeStatusEntry(entry: SkillStatusEntry): SkillsListEntrySummary {
  const missingBins = Array.isArray(entry.missing?.bins) ? entry.missing.bins.slice() : [];
  return {
    name: entry.name,
    source: entry.source,
    bundled: entry.bundled,
    eligible: entry.eligible,
    modelVisible: entry.modelVisible,
    userInvocable: entry.userInvocable,
    commandVisible: entry.commandVisible,
    disabled: entry.disabled,
    blockedByAllowlist: entry.blockedByAllowlist,
    blockedByAgentFilter: entry.blockedByAgentFilter,
    missingCount: missingBins.length,
    missingBins,
    homepage: entry.homepage,
  };
}

function executeListAction(
  workspaceDir: string,
  agentId: string | undefined,
): {
  workspaceDir: string;
  agentId?: string;
  skills: SkillsListEntrySummary[];
} {
  const cfg = getRuntimeConfig();
  const report = buildWorkspaceSkillStatus(workspaceDir, { config: cfg, agentId });
  return {
    workspaceDir: report.workspaceDir,
    agentId: report.agentId,
    skills: report.skills.map(summarizeStatusEntry),
  };
}

function executeCheckAction(
  workspaceDir: string,
  agentId: string | undefined,
): {
  workspaceDir: string;
  agentId?: string;
  issues: SkillsCheckIssue[];
  okCount: number;
} {
  const cfg = getRuntimeConfig();
  const report = buildWorkspaceSkillStatus(workspaceDir, { config: cfg, agentId });
  const issues: SkillsCheckIssue[] = [];
  let okCount = 0;
  for (const entry of report.skills) {
    const missingBins = Array.isArray(entry.missing?.bins) ? entry.missing.bins.slice() : [];
    const configIssues = (entry.configChecks ?? []).filter((check) => !check.satisfied);
    if (entry.disabled) {
      issues.push({ name: entry.name, reason: "disabled" });
      continue;
    }
    if (entry.blockedByAllowlist) {
      issues.push({ name: entry.name, reason: "blocked", blockedBy: "allowlist" });
      continue;
    }
    if (entry.blockedByAgentFilter) {
      issues.push({ name: entry.name, reason: "blocked", blockedBy: "agent-filter" });
      continue;
    }
    if (missingBins.length > 0) {
      issues.push({
        name: entry.name,
        reason: "missing-requirements",
        missingBins,
      });
      continue;
    }
    if (configIssues.length > 0) {
      issues.push({
        name: entry.name,
        reason: "config-check",
        configCheckLabels: configIssues.map((c) => c.path),
      });
      continue;
    }
    okCount += 1;
  }
  return { workspaceDir: report.workspaceDir, agentId: report.agentId, issues, okCount };
}

function executeInstallRequestAction(
  params: Record<string, unknown>,
): SkillsInstallRequestPlan {
  const slug = readStringParam(params, "slug", { required: true });
  const version = trimToUndefined(readStringParam(params, "version"));
  const baseUrl = trimToUndefined(readStringParam(params, "baseUrl"));
  const reason = trimToUndefined(readStringParam(params, "reason"));
  return {
    pluginId: "openclaw.skills",
    toolName: "skills.install",
    slug,
    version,
    baseUrl,
    reason,
    approval: {
      required: true,
      decisionMode: "allow-once",
      note:
        "skills.install is gated by plugin.approval.request. Channel adapter must obtain an explicit allow-once decision before invoking the install path. This tool only emits the plan; it never installs.",
    },
  };
}

type SkillsInstallActionResult =
  | {
      action: "install";
      status: "installed";
      slug: string;
      version: string;
      targetDir: string;
      approvalId: string;
      decision: "allow-once";
    }
  | {
      action: "install";
      status: "denied" | "cancelled" | "approval-failed";
      slug: string;
      approvalId?: string;
      decision?: string | null;
      reason: string;
    }
  | {
      action: "install";
      status: "install-failed";
      slug: string;
      approvalId: string;
      decision: string;
      error: string;
    };

type CallGatewayToolFn = typeof callGatewayTool;

async function requestSkillInstallApprovalDecision(
  callGateway: CallGatewayToolFn,
  payload: {
    slug: string;
    version?: string;
    baseUrl?: string;
    reason?: string;
    workspaceDir: string;
    agentId?: string;
  },
): Promise<{ id: string; decision: string | null } | { error: string }> {
  try {
    // PluginApprovalRequestPayload accepts severity ∈ {"info","warning","critical"}.
    // Skill installs are supply-chain operations — warn by default.
    const descriptionParts = [
      payload.reason ? `Reason: ${payload.reason}` : null,
      payload.baseUrl ? `Registry: ${payload.baseUrl}` : null,
      `Workspace: ${payload.workspaceDir}`,
    ].filter((part): part is string => part !== null);
    const requestResult = await callGateway<{ id?: string; decision?: string | null }>(
      "plugin.approval.request",
      { timeoutMs: 180_000 },
      {
        pluginId: "openclaw.skills",
        toolName: "skills.install",
        title: `Install skill "${payload.slug}"${payload.version ? `@${payload.version}` : ""}`,
        description: descriptionParts.join(" · "),
        severity: "warning",
        allowedDecisions: ["allow-once", "deny"],
        ...(payload.agentId ? { agentId: payload.agentId } : {}),
        timeoutMs: 180_000,
        twoPhase: true,
      },
      { expectFinal: false },
    );
    const id = requestResult?.id;
    if (!id) {
      return { error: "Plugin approval request did not return an id" };
    }
    if (Object.prototype.hasOwnProperty.call(requestResult, "decision")) {
      return { id, decision: requestResult.decision ?? null };
    }
    const waitResult = await callGateway<{ id?: string; decision?: string | null }>(
      "plugin.approval.waitDecision",
      { timeoutMs: 190_000 },
      { id },
    );
    return { id, decision: waitResult?.decision ?? null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

async function executeInstallAction(
  params: Record<string, unknown>,
  ctx: {
    workspaceDir: string;
    agentId?: string;
    callGateway: CallGatewayToolFn;
  },
): Promise<SkillsInstallActionResult> {
  const slug = readStringParam(params, "slug", { required: true });
  const version = trimToUndefined(readStringParam(params, "version"));
  const baseUrl = trimToUndefined(readStringParam(params, "baseUrl"));
  const reason = trimToUndefined(readStringParam(params, "reason"));

  const approval = await requestSkillInstallApprovalDecision(ctx.callGateway, {
    slug,
    ...(version ? { version } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(reason ? { reason } : {}),
    workspaceDir: ctx.workspaceDir,
    ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
  });

  if ("error" in approval) {
    return {
      action: "install",
      status: "approval-failed",
      slug,
      reason: approval.error,
    };
  }

  if (approval.decision === null) {
    return {
      action: "install",
      status: "cancelled",
      slug,
      approvalId: approval.id,
      decision: null,
      reason: "Plugin approval was cancelled or not routed",
    };
  }

  if (approval.decision !== "allow-once") {
    return {
      action: "install",
      status: "denied",
      slug,
      approvalId: approval.id,
      decision: approval.decision,
      reason: `Plugin approval decision was ${approval.decision} (expected allow-once)`,
    };
  }

  const installResult: InstallClawHubSkillResult = await installSkillFromClawHub({
    workspaceDir: ctx.workspaceDir,
    slug,
    ...(version ? { version } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  });

  if (!installResult.ok) {
    return {
      action: "install",
      status: "install-failed",
      slug,
      approvalId: approval.id,
      decision: approval.decision,
      error: installResult.error,
    };
  }

  return {
    action: "install",
    status: "installed",
    slug: installResult.slug,
    version: installResult.version,
    targetDir: installResult.targetDir,
    approvalId: approval.id,
    decision: "allow-once",
  };
}

export function createSkillsTool(opts?: SkillsToolCreateOptions): AnyAgentTool {
  return {
    label: "Skills",
    name: "skills",
    description:
      "Discover and inspect OpenClaw skills. Read-only by default: search/info hit the ClawHub registry, list/check report on workspace-installed skills, install_request emits an approval plan that a separate approval flow must consume before any install runs. This tool never installs anything on its own.",
    parameters: SkillsToolSchema,
    execute: async (_toolCallId, args) => {
      const params = asToolParamsRecord(args);
      const action = readStringParam(params, "action", { required: true });
      const cfg = getRuntimeConfig();
      const workspaceDirOverride = trimToUndefined(opts?.workspaceDir);
      const agentIdOverride =
        trimToUndefined(readStringParam(params, "agentId")) ?? trimToUndefined(opts?.agentId);

      switch (action) {
        case "search": {
          const results = await executeSearchAction(params);
          return jsonResult({ action, results });
        }
        case "info": {
          const detail = await executeInfoAction(params);
          return jsonResult({ action, detail });
        }
        case "list": {
          const workspaceDir =
            workspaceDirOverride ?? resolveDefaultSkillsWorkspaceDir(cfg, agentIdOverride);
          return jsonResult({ action, ...executeListAction(workspaceDir, agentIdOverride) });
        }
        case "check": {
          const workspaceDir =
            workspaceDirOverride ?? resolveDefaultSkillsWorkspaceDir(cfg, agentIdOverride);
          return jsonResult({ action, ...executeCheckAction(workspaceDir, agentIdOverride) });
        }
        case "install_request": {
          const plan = executeInstallRequestAction(params);
          return jsonResult({ action, plan });
        }
        case "install": {
          const workspaceDir =
            workspaceDirOverride ?? resolveDefaultSkillsWorkspaceDir(cfg, agentIdOverride);
          const installResult = await executeInstallAction(params, {
            workspaceDir,
            ...(agentIdOverride ? { agentId: agentIdOverride } : {}),
            callGateway: opts?.callGateway ?? callGatewayTool,
          });
          return jsonResult(installResult);
        }
        default:
          throw new ToolInputError(`Unknown skills action: ${action}`);
      }
    },
  };
}

function resolveDefaultSkillsWorkspaceDir(
  cfg: ReturnType<typeof getRuntimeConfig>,
  agentId: string | undefined,
): string {
  const resolvedAgentId = agentId ?? resolveDefaultAgentId(cfg);
  return resolveAgentWorkspaceDir(cfg, resolvedAgentId);
}

export type {
  SkillsSearchResultEntry,
  SkillsListEntrySummary,
  SkillsCheckIssue,
  SkillsInstallRequestPlan,
};

// Re-export the lockfile type at the tool boundary so callers wiring approval
// can reason about lock state without reaching into `skills-clawhub.ts`
// directly.
export type { ClawHubSkillsLockfile };
