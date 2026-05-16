// Phase 1 — Telegram auto model override classifier.
//
// Pure, stateless classifier that decides whether a Telegram inbound message
// is "hard enough" to warrant a one-turn Opus escalation while keeping
// general chat on Sonnet. The classifier never persists session state and
// never overrides explicit user/session/heartbeat model selections.
//
// Caller (bot-message-dispatch.ts) wires the returned override into the
// reply-directive layer where get-reply-directives.ts resolves the raw alias
// against the configured ModelAliasIndex. If alias resolution fails the
// override is dropped — never a hardcoded model id.

export type AutoModelOverrideSource = "auto";

export type AutoModelOverride = {
  readonly raw: string;
  readonly source: AutoModelOverrideSource;
};

export type ResolveAutoModelOverrideParams = {
  /** Cleaned message body (after directive parsing). */
  readonly text: string | null | undefined;
  /** True when the inbound is a native Telegram command (/start, /model, ...). */
  readonly isNativeCommand?: boolean;
  /** User typed an inline /model alias or explicit override directive. */
  readonly hasExplicitModelDirective?: boolean;
  /** Session already has a sticky model override (e.g. /model opus previously). */
  readonly hasSessionModelOverride?: boolean;
  /** Heartbeat or system pipeline already pinned a model for this turn. */
  readonly hasHeartbeatModelOverride?: boolean;
  /**
   * Minimum character length before classification kicks in. Short messages
   * ("ok", "고마워") never escalate. Default 18.
   */
  readonly minBodyLength?: number;
  /** Alias to escalate to. Default "opus" — caller's alias index resolves it. */
  readonly targetAlias?: string;
};

const DEFAULT_MIN_BODY_LENGTH = 18;
const DEFAULT_TARGET_ALIAS = "opus";

// Trigger phrases must be lowercase. Matching is case-insensitive substring
// (Korean has no case, English is normalized). Phrases stay conservative —
// short generic verbs like "분석" alone are not enough.
const HARD_TASK_TRIGGERS: ReadonlyArray<string> = [
  // Korean
  "opus",
  "오퍼스",
  "최고 성능",
  "최고성능",
  "최상위 모델",
  "깊게",
  "심층",
  "심도있",
  "심도 있",
  "매우 어렵",
  "정말 어렵",
  "굉장히 어렵",
  "전체 설계",
  "전체 아키텍처",
  "전체아키텍처",
  "장시간 구현",
  "장기 구현",
  "복잡한 디버깅",
  "복잡한 구현",
  "복잡한 리팩터",
  "대규모 리팩터",
  "대규모 분석",
  "리서치",
  // English
  "deeply",
  "deep dive",
  "in-depth",
  "in depth",
  "complex architecture",
  "complex debug",
  "complex debugging",
  "complex refactor",
  "large refactor",
  "extensive analysis",
  "extensive design",
  "long running implementation",
  "long-running implementation",
  "highest performance",
  "most capable model",
];

// Admin / housekeeping intents that must NEVER auto-escalate even if their
// body happens to contain a trigger word.
const ADMIN_INTENT_PATTERNS: ReadonlyArray<RegExp> = [
  /^\s*\/(start|help|status|model|models|skill|skills|approve|reject|cancel|reset|model_list|skill_list|wake)\b/i,
  /^\s*(상태|승인|거절|취소|리셋)\s*$/,
];

function normalizeForMatch(value: string): string {
  return value.toLowerCase().normalize("NFC");
}

function looksLikeAdminIntent(text: string): boolean {
  for (const pattern of ADMIN_INTENT_PATTERNS) {
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

function containsHardTaskTrigger(normalizedText: string): boolean {
  for (const trigger of HARD_TASK_TRIGGERS) {
    if (normalizedText.includes(trigger)) {
      return true;
    }
  }
  return false;
}

/**
 * Decide whether to auto-escalate this Telegram turn to the Opus tier.
 *
 * Returns undefined for the common case (regular chat). Returns a one-turn
 * `{ raw, source: "auto" }` override only when the message is long enough,
 * contains a conservative "hard task" signal, and no higher-priority model
 * selection (explicit directive / session sticky / heartbeat) already wins.
 *
 * The caller is responsible for treating the override as one-turn — this
 * function is stateless and never inspects history.
 */
export function resolveTelegramAutoModelOverride(
  params: ResolveAutoModelOverrideParams,
): AutoModelOverride | undefined {
  if (params.isNativeCommand) {
    return undefined;
  }
  if (params.hasExplicitModelDirective) {
    return undefined;
  }
  if (params.hasSessionModelOverride) {
    return undefined;
  }
  if (params.hasHeartbeatModelOverride) {
    return undefined;
  }

  const raw = typeof params.text === "string" ? params.text.trim() : "";
  if (!raw) {
    return undefined;
  }
  if (looksLikeAdminIntent(raw)) {
    return undefined;
  }

  const minLength = params.minBodyLength ?? DEFAULT_MIN_BODY_LENGTH;
  if (raw.length < minLength) {
    return undefined;
  }

  const normalized = normalizeForMatch(raw);
  if (!containsHardTaskTrigger(normalized)) {
    return undefined;
  }

  const targetAlias = params.targetAlias?.trim() || DEFAULT_TARGET_ALIAS;
  return {
    raw: targetAlias,
    source: "auto",
  };
}

/** Exposed only for tests that want to assert the policy surface. */
export const __INTERNAL_HARD_TASK_TRIGGERS = HARD_TASK_TRIGGERS;
export const __INTERNAL_DEFAULT_MIN_BODY_LENGTH = DEFAULT_MIN_BODY_LENGTH;
