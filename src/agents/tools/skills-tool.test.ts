import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { createSkillsTool } from "./skills-tool.js";

// Lightweight shape assertion helpers — skills-tool is a thin orchestrator
// over `searchClawHubSkills` / `fetchClawHubSkillDetail` / `buildWorkspaceSkillStatus`,
// so we focus on input validation, action routing, and the install_request
// approval-plan contract. The heavy I/O paths are covered by the underlying
// modules' own tests.

vi.mock("../../config/config.js", () => ({
  getRuntimeConfig: () => ({}),
}));

vi.mock("../agent-scope.js", () => ({
  resolveAgentWorkspaceDir: (_cfg: unknown, _agentId: string) => "/tmp/openclaw-skills-tool-test",
  resolveDefaultAgentId: (_cfg: unknown) => "main",
}));

const { installSkillFromClawHubMock } = vi.hoisted(() => ({
  installSkillFromClawHubMock: vi.fn(),
}));

vi.mock("../skills-clawhub.js", () => ({
  searchSkillsFromClawHub: vi.fn(async ({ query, limit }: { query?: string; limit?: number }) => {
    return [
      {
        score: 0.9,
        slug: "sample-skill",
        displayName: "Sample Skill",
        summary: query ? `matched ${query}` : "no query",
        version: "1.2.3",
        updatedAt: 1_700_000_000,
      },
    ].slice(0, limit ?? 1);
  }),
  installSkillFromClawHub: installSkillFromClawHubMock,
}));

vi.mock("../../infra/clawhub.js", () => ({
  fetchClawHubSkillDetail: vi.fn(async ({ slug }: { slug: string }) => ({
    skill: {
      slug,
      displayName: `${slug} display`,
      summary: "sample summary",
      createdAt: 1,
      updatedAt: 2,
    },
    latestVersion: { version: "1.2.3", createdAt: 1 },
  })),
}));

vi.mock("../skills-status.js", () => ({
  buildWorkspaceSkillStatus: () => ({
    workspaceDir: "/tmp/openclaw-skills-tool-test",
    managedSkillsDir: "/tmp/skills",
    agentId: "main",
    skills: [
      {
        name: "ok-skill",
        description: "",
        source: "workspace",
        bundled: false,
        filePath: "",
        baseDir: "",
        skillKey: "ok-skill",
        always: false,
        disabled: false,
        blockedByAllowlist: false,
        blockedByAgentFilter: false,
        eligible: true,
        modelVisible: true,
        userInvocable: true,
        commandVisible: true,
        requirements: { bins: [], anyBins: [], env: [], config: [], os: [] },
        missing: { bins: [], anyBins: [], env: [], config: [], os: [] },
        configChecks: [],
        install: [],
      },
      {
        name: "broken-skill",
        description: "",
        source: "workspace",
        bundled: false,
        filePath: "",
        baseDir: "",
        skillKey: "broken-skill",
        always: false,
        disabled: false,
        blockedByAllowlist: false,
        blockedByAgentFilter: false,
        eligible: false,
        modelVisible: false,
        userInvocable: false,
        commandVisible: false,
        requirements: { bins: ["nodexx"], anyBins: [], env: [], config: [], os: [] },
        missing: { bins: ["nodexx"], anyBins: [], env: [], config: [], os: [] },
        configChecks: [],
        install: [],
      },
    ],
  }),
}));

function parseToolJson(result: AgentToolResult<unknown>): unknown {
  const content = result.content ?? [];
  const first = Array.isArray(content) ? content[0] : undefined;
  if (first && typeof first === "object" && "text" in first && typeof first.text === "string") {
    return JSON.parse(first.text);
  }
  throw new Error("skills-tool returned non-text content");
}

describe("skills-tool", () => {
  it("rejects unknown action", async () => {
    const tool = createSkillsTool();
    await expect(tool.execute("call-1", { action: "explode" })).rejects.toThrow(/Unknown skills action/i);
  });

  it("requires an action", async () => {
    const tool = createSkillsTool();
    await expect(tool.execute("call-2", {})).rejects.toThrow(/action required/i);
  });

  it("search returns slug+score entries clamped to limit", async () => {
    const tool = createSkillsTool();
    const result = await tool.execute("call-3", { action: "search", query: "foo", limit: 1 });
    const parsed = parseToolJson(result) as { action: string; results: Array<{ slug: string; score: number }> };
    expect(parsed.action).toBe("search");
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0]?.slug).toBe("sample-skill");
    expect(parsed.results[0]?.score).toBeGreaterThan(0);
  });

  it("info requires slug", async () => {
    const tool = createSkillsTool();
    await expect(tool.execute("call-4", { action: "info" })).rejects.toThrow(/slug required/i);
  });

  it("info returns the upstream ClawHub detail", async () => {
    const tool = createSkillsTool();
    const result = await tool.execute("call-5", { action: "info", slug: "sample-skill" });
    const parsed = parseToolJson(result) as { action: string; detail: { skill: { slug: string } } };
    expect(parsed.action).toBe("info");
    expect(parsed.detail.skill.slug).toBe("sample-skill");
  });

  it("list summarizes workspace skills", async () => {
    const tool = createSkillsTool({ workspaceDir: "/tmp/openclaw-skills-tool-test", agentId: "main" });
    const result = await tool.execute("call-6", { action: "list" });
    const parsed = parseToolJson(result) as {
      action: string;
      skills: Array<{ name: string; missingBins: string[] }>;
    };
    expect(parsed.action).toBe("list");
    const names = parsed.skills.map((s) => s.name);
    expect(names).toEqual(["ok-skill", "broken-skill"]);
    const broken = parsed.skills.find((s) => s.name === "broken-skill");
    expect(broken?.missingBins).toEqual(["nodexx"]);
  });

  it("check splits ok vs issues", async () => {
    const tool = createSkillsTool({ workspaceDir: "/tmp/openclaw-skills-tool-test", agentId: "main" });
    const result = await tool.execute("call-7", { action: "check" });
    const parsed = parseToolJson(result) as {
      action: string;
      okCount: number;
      issues: Array<{ name: string; reason: string; missingBins?: string[] }>;
    };
    expect(parsed.action).toBe("check");
    expect(parsed.okCount).toBe(1);
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0]?.name).toBe("broken-skill");
    expect(parsed.issues[0]?.reason).toBe("missing-requirements");
    expect(parsed.issues[0]?.missingBins).toEqual(["nodexx"]);
  });

  it("install_request emits the approval plan without performing install", async () => {
    const tool = createSkillsTool();
    const result = await tool.execute("call-8", {
      action: "install_request",
      slug: "sample-skill",
      version: "1.2.3",
      reason: "needed for the X task",
    });
    const parsed = parseToolJson(result) as {
      action: string;
      plan: {
        pluginId: string;
        toolName: string;
        slug: string;
        version?: string;
        reason?: string;
        approval: { required: boolean; decisionMode: string };
      };
    };
    expect(parsed.action).toBe("install_request");
    expect(parsed.plan.pluginId).toBe("openclaw.skills");
    expect(parsed.plan.toolName).toBe("skills.install");
    expect(parsed.plan.slug).toBe("sample-skill");
    expect(parsed.plan.version).toBe("1.2.3");
    expect(parsed.plan.reason).toBe("needed for the X task");
    expect(parsed.plan.approval.required).toBe(true);
    expect(parsed.plan.approval.decisionMode).toBe("allow-once");
  });

  it("install_request requires slug", async () => {
    const tool = createSkillsTool();
    await expect(
      tool.execute("call-9", { action: "install_request" }),
    ).rejects.toThrow(/slug required/i);
  });

  describe("install action (approval-gated)", () => {
    beforeEach(() => {
      installSkillFromClawHubMock.mockReset();
    });

    function makeApprovalGateway(
      decisions: Array<{ id?: string; decision?: string | null }>,
      onCall?: (method: string, params?: unknown) => void,
    ) {
      let index = 0;
      return vi.fn(async (method: string, _opts: unknown, params: unknown) => {
        onCall?.(method, params);
        if (method === "plugin.approval.request") {
          const next = decisions[index] ?? { decision: null };
          // expectFinal:false path returns immediately with id (and maybe decision).
          return next;
        }
        if (method === "plugin.approval.waitDecision") {
          const next = decisions[index] ?? { decision: null };
          index += 1;
          return next;
        }
        return {};
      });
    }

    it("installs when plugin.approval.request resolves allow-once", async () => {
      installSkillFromClawHubMock.mockResolvedValueOnce({
        ok: true,
        slug: "sample-skill",
        version: "1.2.3",
        targetDir: "/tmp/openclaw-skills-tool-test/skills/sample-skill",
        detail: { skill: { slug: "sample-skill" } },
      });
      const callGateway = makeApprovalGateway([{ id: "approval-1", decision: "allow-once" }]);
      const tool = createSkillsTool({
        workspaceDir: "/tmp/openclaw-skills-tool-test",
        agentId: "main",
        callGateway: callGateway as never,
      });
      const result = await tool.execute("call-install-1", {
        action: "install",
        slug: "sample-skill",
        version: "1.2.3",
        reason: "test install",
      });
      const parsed = parseToolJson(result) as {
        action: string;
        status: string;
        slug: string;
        version?: string;
        approvalId?: string;
        decision?: string;
      };
      expect(parsed.action).toBe("install");
      expect(parsed.status).toBe("installed");
      expect(parsed.slug).toBe("sample-skill");
      expect(parsed.version).toBe("1.2.3");
      expect(parsed.approvalId).toBe("approval-1");
      expect(parsed.decision).toBe("allow-once");
      expect(installSkillFromClawHubMock).toHaveBeenCalledTimes(1);
      const installCall = installSkillFromClawHubMock.mock.calls.at(0)?.[0];
      expect(installCall).toMatchObject({
        workspaceDir: "/tmp/openclaw-skills-tool-test",
        slug: "sample-skill",
        version: "1.2.3",
      });
    });

    it("does not install when plugin.approval.request returns deny", async () => {
      const callGateway = makeApprovalGateway([{ id: "approval-2", decision: "deny" }]);
      const tool = createSkillsTool({
        workspaceDir: "/tmp/openclaw-skills-tool-test",
        agentId: "main",
        callGateway: callGateway as never,
      });
      const result = await tool.execute("call-install-2", {
        action: "install",
        slug: "sample-skill",
      });
      const parsed = parseToolJson(result) as { status: string; decision?: string };
      expect(parsed.status).toBe("denied");
      expect(parsed.decision).toBe("deny");
      expect(installSkillFromClawHubMock).not.toHaveBeenCalled();
    });

    it("does not install when plugin.approval.request returns null (no route)", async () => {
      const callGateway = makeApprovalGateway([{ id: "approval-3", decision: null }]);
      const tool = createSkillsTool({
        workspaceDir: "/tmp/openclaw-skills-tool-test",
        agentId: "main",
        callGateway: callGateway as never,
      });
      const result = await tool.execute("call-install-3", {
        action: "install",
        slug: "sample-skill",
      });
      const parsed = parseToolJson(result) as { status: string };
      expect(parsed.status).toBe("cancelled");
      expect(installSkillFromClawHubMock).not.toHaveBeenCalled();
    });

    it("reports install-failed when installSkillFromClawHub returns ok: false", async () => {
      installSkillFromClawHubMock.mockResolvedValueOnce({
        ok: false,
        error: "scanner blocked sample-skill",
      });
      const callGateway = makeApprovalGateway([{ id: "approval-4", decision: "allow-once" }]);
      const tool = createSkillsTool({
        workspaceDir: "/tmp/openclaw-skills-tool-test",
        agentId: "main",
        callGateway: callGateway as never,
      });
      const result = await tool.execute("call-install-4", {
        action: "install",
        slug: "sample-skill",
      });
      const parsed = parseToolJson(result) as { status: string; error?: string; approvalId?: string };
      expect(parsed.status).toBe("install-failed");
      expect(parsed.error).toContain("scanner blocked");
      expect(parsed.approvalId).toBe("approval-4");
    });

    it("reports approval-failed when plugin.approval.request throws", async () => {
      const callGateway = vi.fn(async () => {
        throw new Error("gateway down");
      });
      const tool = createSkillsTool({
        workspaceDir: "/tmp/openclaw-skills-tool-test",
        agentId: "main",
        callGateway: callGateway as never,
      });
      const result = await tool.execute("call-install-5", {
        action: "install",
        slug: "sample-skill",
      });
      const parsed = parseToolJson(result) as { status: string; reason?: string };
      expect(parsed.status).toBe("approval-failed");
      expect(parsed.reason).toContain("gateway down");
      expect(installSkillFromClawHubMock).not.toHaveBeenCalled();
    });

    it("install action requires slug", async () => {
      const tool = createSkillsTool();
      await expect(tool.execute("call-install-6", { action: "install" })).rejects.toThrow(
        /slug required/i,
      );
    });

    it("uses plugin.approval.waitDecision when the request response lacks decision", async () => {
      installSkillFromClawHubMock.mockResolvedValueOnce({
        ok: true,
        slug: "sample-skill",
        version: "1.2.3",
        targetDir: "/tmp/openclaw-skills-tool-test/skills/sample-skill",
        detail: { skill: { slug: "sample-skill" } },
      });
      const seenMethods: string[] = [];
      const callGateway = vi.fn(async (method: string) => {
        seenMethods.push(method);
        if (method === "plugin.approval.request") {
          return { id: "approval-7" };
        }
        if (method === "plugin.approval.waitDecision") {
          return { id: "approval-7", decision: "allow-once" };
        }
        return {};
      });
      const tool = createSkillsTool({
        workspaceDir: "/tmp/openclaw-skills-tool-test",
        agentId: "main",
        callGateway: callGateway as never,
      });
      const result = await tool.execute("call-install-7", {
        action: "install",
        slug: "sample-skill",
      });
      const parsed = parseToolJson(result) as { status: string };
      expect(parsed.status).toBe("installed");
      expect(seenMethods).toContain("plugin.approval.request");
      expect(seenMethods).toContain("plugin.approval.waitDecision");
    });
  });
});
