import { describe, expect, it } from "vitest";

import {
  resolveTelegramAutoModelOverride,
  __INTERNAL_DEFAULT_MIN_BODY_LENGTH,
} from "./auto-model-override.js";

describe("resolveTelegramAutoModelOverride — defaults to undefined", () => {
  it("returns undefined for short greetings", () => {
    expect(resolveTelegramAutoModelOverride({ text: "안녕" })).toBeUndefined();
    expect(resolveTelegramAutoModelOverride({ text: "ok thanks" })).toBeUndefined();
  });

  it("returns undefined for empty or null text", () => {
    expect(resolveTelegramAutoModelOverride({ text: "" })).toBeUndefined();
    expect(resolveTelegramAutoModelOverride({ text: "   " })).toBeUndefined();
    expect(resolveTelegramAutoModelOverride({ text: null })).toBeUndefined();
    expect(resolveTelegramAutoModelOverride({ text: undefined })).toBeUndefined();
  });

  it("returns undefined for a long generic message without trigger words", () => {
    const text =
      "오늘 점심 메뉴 추천해줄래? 회사 근처 식당이면 좋겠고 매운 음식은 피하고 싶어. 어디가 좋을까?";
    expect(text.length).toBeGreaterThan(__INTERNAL_DEFAULT_MIN_BODY_LENGTH);
    expect(resolveTelegramAutoModelOverride({ text })).toBeUndefined();
  });
});

describe("resolveTelegramAutoModelOverride — escalates on hard-task triggers", () => {
  it("escalates Korean 전체 아키텍처 / 깊게 / 복잡한 디버깅", () => {
    const cases = [
      "이 프로젝트의 전체 아키텍처를 깊게 분석해줘. 의존 그래프까지 그려주면 좋겠다.",
      "복잡한 디버깅이 필요해. race condition으로 보이는 상황이 발생해.",
      "Opus로 전체 설계 다시 잡아줘. 현재 모듈 경계를 다 점검하고 싶어.",
    ];
    for (const text of cases) {
      const result = resolveTelegramAutoModelOverride({ text });
      expect(result, `case: ${text}`).toEqual({ raw: "opus", source: "auto" });
    }
  });

  it("escalates English deep-dive / complex architecture phrases", () => {
    const cases = [
      "Please do a deep dive into the routing layer and propose a refactor.",
      "I need a complex architecture review across all the gateway extensions.",
      "Use the most capable model for this — extensive analysis required.",
    ];
    for (const text of cases) {
      const result = resolveTelegramAutoModelOverride({ text });
      expect(result, `case: ${text}`).toEqual({ raw: "opus", source: "auto" });
    }
  });

  it("respects custom targetAlias", () => {
    const result = resolveTelegramAutoModelOverride({
      text: "전체 아키텍처를 깊게 다시 짜줘.",
      targetAlias: "opus-hard",
    });
    expect(result).toEqual({ raw: "opus-hard", source: "auto" });
  });
});

describe("resolveTelegramAutoModelOverride — priority gates", () => {
  const hardText = "전체 아키텍처를 깊게 다시 설계해줘. 복잡한 디버깅 포함.";

  it("never escalates when isNativeCommand is true", () => {
    expect(
      resolveTelegramAutoModelOverride({ text: hardText, isNativeCommand: true }),
    ).toBeUndefined();
  });

  it("never escalates when the user typed an explicit model directive", () => {
    expect(
      resolveTelegramAutoModelOverride({ text: hardText, hasExplicitModelDirective: true }),
    ).toBeUndefined();
  });

  it("never escalates when a session-sticky override already exists", () => {
    expect(
      resolveTelegramAutoModelOverride({ text: hardText, hasSessionModelOverride: true }),
    ).toBeUndefined();
  });

  it("never escalates when a heartbeat override pinned the model", () => {
    expect(
      resolveTelegramAutoModelOverride({ text: hardText, hasHeartbeatModelOverride: true }),
    ).toBeUndefined();
  });
});

describe("resolveTelegramAutoModelOverride — admin intent guards", () => {
  it("ignores native slash commands even with trigger words", () => {
    const cases = [
      "/model 전체 아키텍처를 깊게 보고싶어",
      "/skills 복잡한 디버깅 도구 추천",
      "/status",
      "/approve",
    ];
    for (const text of cases) {
      expect(resolveTelegramAutoModelOverride({ text }), `case: ${text}`).toBeUndefined();
    }
  });

  it("ignores bare admin Korean nouns", () => {
    expect(resolveTelegramAutoModelOverride({ text: "상태" })).toBeUndefined();
    expect(resolveTelegramAutoModelOverride({ text: "승인" })).toBeUndefined();
  });
});

describe("resolveTelegramAutoModelOverride — length threshold", () => {
  it("honors a custom minBodyLength", () => {
    const text = "깊게 분석"; // 7 chars including space
    expect(resolveTelegramAutoModelOverride({ text })).toBeUndefined();
    expect(
      resolveTelegramAutoModelOverride({ text, minBodyLength: 4 }),
    ).toEqual({ raw: "opus", source: "auto" });
  });
});
