import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import type { TemplateContext } from "../templating.js";
import { resolveReplyDirectives } from "./get-reply-directives.js";
import { buildTestCtx } from "./test-ctx.js";

const mocks = vi.hoisted(() => ({
  createModelSelectionState: vi.fn(),
  applyInlineDirectiveOverrides: vi.fn(),
  resolveFastModeState: vi.fn(),
  resolveReplyExecOverrides: vi.fn(),
}));

function makeSessionEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "session-id",
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeTypingController() {
  return {
    onReplyStart: async () => {},
    startTypingLoop: async () => {},
    startTypingOnText: async () => {},
    refreshTypingTtl: () => {},
    isActive: () => false,
    markRunComplete: () => {},
    markDispatchIdle: () => {},
    cleanup: vi.fn(),
  };
}

function makeOpusAliasIndex() {
  return {
    byAlias: new Map([
      [
        "opus",
        {
          alias: "opus",
          ref: { provider: "anthropic", model: "claude-opus-4-7" },
        },
      ],
    ]),
    byKey: new Map(),
  };
}

function parsePlainBody(body: string) {
  return {
    cleaned: body,
    hasThinkDirective: false,
    hasVerboseDirective: false,
    hasTraceDirective: false,
    traceLevel: undefined,
    rawTraceLevel: undefined,
    hasFastDirective: false,
    hasReasoningDirective: false,
    hasElevatedDirective: false,
    hasExecDirective: false,
    hasModelDirective: false,
    hasQueueDirective: false,
    hasStatusDirective: false,
    queueReset: false,
    thinkLevel: undefined,
    verboseLevel: undefined,
    fastMode: undefined,
    reasoningLevel: undefined,
    elevatedLevel: undefined,
    rawElevatedLevel: undefined,
    rawModelDirective: undefined,
    execSecurity: undefined,
  };
}

function parseInlineDirectivesForTest(body: string) {
  const normalized = body.trim();
  if (normalized === "/opus") {
    return {
      ...parsePlainBody(""),
      hasModelDirective: true,
      rawModelDirective: "opus",
    };
  }
  return parsePlainBody(body);
}

function mockCallInput(
  mock: { mock: { calls: unknown[][] } },
  index = 0,
): Record<string, unknown> {
  const call = mock.mock.calls[index];
  if (!call) {
    throw new Error(`Expected mock call ${index}`);
  }
  const input = call[0];
  if (!input || typeof input !== "object") {
    throw new Error(`expected mock input ${index}`);
  }
  return input as Record<string, unknown>;
}

vi.mock("../../agents/agent-scope.js", () => ({
  listAgentEntries: vi.fn(() => []),
}));

vi.mock("../../agents/defaults.js", () => ({
  DEFAULT_CONTEXT_TOKENS: 8192,
}));

vi.mock("../../agents/fast-mode.js", () => ({
  resolveFastModeState: (...args: unknown[]) => mocks.resolveFastModeState(...args),
}));

vi.mock("../../agents/sandbox/runtime-status.js", () => ({
  resolveSandboxRuntimeStatus: vi.fn(() => ({ sandboxed: false })),
}));

vi.mock("../../routing/session-key.js", () => ({
  normalizeAgentId: (value: string) => value,
}));

vi.mock("../commands-text-routing.js", () => ({
  shouldHandleTextCommands: vi.fn(() => false),
}));

vi.mock("./commands-context.js", () => ({
  buildCommandContext: vi.fn((params: { commandAuthorized?: boolean }) => ({
    surface: "telegram",
    channel: "telegram",
    channelId: "telegram",
    ownerList: [],
    senderIsOwner: params.commandAuthorized === true,
    isAuthorizedSender: params.commandAuthorized === true,
    senderId: undefined,
    abortKey: "abort-key",
    rawBodyNormalized: "hello",
    commandBodyNormalized: "hello",
    from: "telegram:+1000",
    to: "telegram:+2000",
  })),
}));

vi.mock("./directive-handling.parse.js", () => ({
  parseInlineDirectives: vi.fn(parseInlineDirectivesForTest),
}));

vi.mock("./get-reply-directive-aliases.js", () => ({
  reserveSkillCommandNames: vi.fn(),
  resolveConfiguredDirectiveAliases: vi.fn(() => []),
}));

vi.mock("./get-reply-directives-apply.js", () => ({
  applyInlineDirectiveOverrides: (...args: unknown[]) =>
    mocks.applyInlineDirectiveOverrides(...args),
}));

vi.mock("./get-reply-exec-overrides.js", () => ({
  resolveReplyExecOverrides: (...args: unknown[]) => mocks.resolveReplyExecOverrides(...args),
}));

vi.mock("./get-reply-fast-path.js", () => ({
  shouldUseReplyFastTestRuntime: vi.fn(() => false),
}));

vi.mock("./groups.js", () => ({
  defaultGroupActivation: vi.fn(() => "always"),
  resolveGroupRequireMention: vi.fn(async () => false),
}));

vi.mock("./model-selection.js", () => ({
  createFastTestModelSelectionState: vi.fn(),
  createModelSelectionState: (...args: unknown[]) => mocks.createModelSelectionState(...args),
  resolveContextTokens: vi.fn(() => 4096),
}));

vi.mock("./reply-elevated.js", () => ({
  formatElevatedUnavailableMessage: vi.fn(() => "elevated unavailable"),
  resolveElevatedPermissions: vi.fn(() => ({
    enabled: true,
    allowed: true,
    failures: [],
  })),
}));

type ResolveAutoOverrideParams = {
  body?: string;
  commandAuthorized?: boolean;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  hasResolvedHeartbeatModelOverride?: boolean;
  isGroup?: boolean;
  autoModelOverride?: { raw: string; source: "auto" };
};

async function runResolve(params: ResolveAutoOverrideParams) {
  const body = params.body ?? "hello";
  const sessionKey = "agent:main:telegram:+2000";
  return await resolveReplyDirectives({
    ctx: buildTestCtx({
      Body: body,
      CommandBody: body,
      CommandAuthorized: params.commandAuthorized ?? true,
      Provider: "telegram",
      Surface: "telegram",
    }),
    cfg: {},
    agentId: "main",
    agentDir: "/tmp/main-agent",
    workspaceDir: "/tmp",
    agentCfg: {},
    sessionCtx: {
      Body: body,
      BodyStripped: body,
      BodyForAgent: body,
      CommandBody: body,
      Provider: "telegram",
    } as TemplateContext,
    sessionEntry: params.sessionEntry ?? makeSessionEntry(),
    sessionStore: params.sessionStore ?? {},
    sessionKey,
    storePath: "/tmp/sessions.json",
    sessionScope: "per-sender",
    groupResolution: undefined,
    isGroup: params.isGroup ?? false,
    triggerBodyNormalized: body,
    resetTriggered: false,
    commandAuthorized: params.commandAuthorized ?? true,
    defaultProvider: "anthropic",
    defaultModel: "claude-sonnet-4-6",
    aliasIndex: makeOpusAliasIndex(),
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    hasResolvedHeartbeatModelOverride: params.hasResolvedHeartbeatModelOverride ?? false,
    typing: makeTypingController(),
    opts: params.autoModelOverride
      ? { autoModelOverride: params.autoModelOverride }
      : undefined,
    skillFilter: undefined,
  });
}

describe("resolveReplyDirectives — autoModelOverride", () => {
  beforeEach(() => {
    mocks.createModelSelectionState.mockReset();
    mocks.applyInlineDirectiveOverrides.mockReset();
    mocks.resolveFastModeState.mockReset();
    mocks.resolveReplyExecOverrides.mockReset();

    mocks.createModelSelectionState.mockImplementation(async (input) => ({
      provider: (input as { provider: string }).provider,
      model: (input as { model: string }).model,
      allowedModelKeys: new Set<string>(),
      allowedModelCatalog: [],
      resetModelOverride: false,
      resolveThinkingCatalog: vi.fn(async () => []),
      resolveDefaultThinkingLevel: vi.fn(async () => "off"),
      resolveDefaultReasoningLevel: vi.fn(async () => "off"),
    }));
    mocks.applyInlineDirectiveOverrides.mockImplementation(async (params) => ({
      kind: "continue",
      directives: params.directives,
      provider: params.provider,
      model: params.model,
      contextTokens: params.contextTokens,
    }));
    mocks.resolveFastModeState.mockReturnValue({ enabled: false });
    mocks.resolveReplyExecOverrides.mockReturnValue(undefined);
  });

  it("applies the auto override (Sonnet → Opus) for an authorized DM with no other model signal", async () => {
    const result = await runResolve({
      body: "이 프로젝트의 전체 아키텍처를 깊게 분석해줘",
      commandAuthorized: true,
      autoModelOverride: { raw: "opus", source: "auto" },
    });

    expect(mockCallInput(mocks.createModelSelectionState).provider).toBe("anthropic");
    expect(mockCallInput(mocks.createModelSelectionState).model).toBe("claude-opus-4-7");
    expect(mockCallInput(mocks.applyInlineDirectiveOverrides).model).toBe("claude-opus-4-7");
    expect(result.kind).toBe("continue");
    if (result.kind === "continue") {
      expect(result.result.model).toBe("claude-opus-4-7");
      expect(result.result.provider).toBe("anthropic");
    }
  });

  it("keeps Sonnet when no auto override is provided (group chat regression)", async () => {
    const result = await runResolve({
      body: "오늘 점심 메뉴 추천해줄래?",
      commandAuthorized: true,
      isGroup: true,
      autoModelOverride: undefined,
    });

    expect(mockCallInput(mocks.createModelSelectionState).model).toBe("claude-sonnet-4-6");
    expect(result.kind).toBe("continue");
    if (result.kind === "continue") {
      expect(result.result.model).toBe("claude-sonnet-4-6");
    }
  });

  it("respects an explicit /model directive — auto override is dropped", async () => {
    // `/opus` alone parses as directive-only (cleaned: "", hasModelDirective: true)
    // so the auto override gate must NOT pre-swap the model — applyInlineDirectiveOverrides
    // owns the swap (and is the path that persists to the session for /model directives).
    const result = await runResolve({
      body: "/opus",
      commandAuthorized: true,
      autoModelOverride: { raw: "opus", source: "auto" },
    });

    expect(mockCallInput(mocks.createModelSelectionState).model).toBe("claude-sonnet-4-6");
    expect(mockCallInput(mocks.applyInlineDirectiveOverrides).model).toBe("claude-sonnet-4-6");
    expect(
      (mockCallInput(mocks.applyInlineDirectiveOverrides).directives as { hasModelDirective: boolean })
        .hasModelDirective,
    ).toBe(true);
    expect(result.kind).toBe("continue");
  });

  it("respects a session sticky model override — auto override is dropped", async () => {
    const stickySession = makeSessionEntry({ modelOverride: "claude-haiku-4-5" });
    const result = await runResolve({
      body: "전체 설계를 깊게 다시 잡아줘",
      commandAuthorized: true,
      sessionStore: {
        "agent:main:telegram:+2000": stickySession,
      },
      autoModelOverride: { raw: "opus", source: "auto" },
    });

    expect(mockCallInput(mocks.createModelSelectionState).model).toBe("claude-sonnet-4-6");
    expect(result.kind).toBe("continue");
  });

  it("respects a heartbeat-pinned model — auto override is dropped", async () => {
    const result = await runResolve({
      body: "복잡한 디버깅이 필요해. race condition 같아",
      commandAuthorized: true,
      hasResolvedHeartbeatModelOverride: true,
      autoModelOverride: { raw: "opus", source: "auto" },
    });

    expect(mockCallInput(mocks.createModelSelectionState).model).toBe("claude-sonnet-4-6");
    expect(result.kind).toBe("continue");
  });

  it("ignores the auto override for unauthorized senders", async () => {
    const result = await runResolve({
      body: "전체 아키텍처 깊게 분석해줘",
      commandAuthorized: false,
      autoModelOverride: { raw: "opus", source: "auto" },
    });

    expect(mockCallInput(mocks.createModelSelectionState).model).toBe("claude-sonnet-4-6");
    expect(result.kind).toBe("continue");
  });

  it("drops the auto override silently when the alias does not resolve", async () => {
    const result = await runResolve({
      body: "전체 아키텍처 깊게 분석해줘",
      commandAuthorized: true,
      autoModelOverride: { raw: "nonexistent-alias-xyz", source: "auto" },
    });

    expect(mockCallInput(mocks.createModelSelectionState).model).toBe("claude-sonnet-4-6");
    expect(result.kind).toBe("continue");
  });
});
