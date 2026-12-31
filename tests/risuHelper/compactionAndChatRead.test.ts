import { describe, expect, it } from "vitest";
import {
  buildCompactionMessages,
  buildConversationMessages,
  measureUncompactedHistory,
  selectActiveHistory,
  shouldAutoCompactHistory,
} from "../../frontend/ts/risuHelper/llm";
import {
  DEFAULT_CHAT_MESSAGES_PREVIEW_CHARS,
  formatChatMessageListResult,
  formatSingleChatMessageResult,
} from "../../frontend/ts/risuHelper/readTools";
import type { HelperContext, HelperMessage } from "../../frontend/ts/risuHelper/types";

function makeMessage(
  id: string,
  role: "user" | "assistant",
  content: string,
  extra: Partial<HelperMessage> = {},
): HelperMessage {
  return {
    id,
    role,
    content,
    ...extra,
  };
}

const sampleContext: HelperContext = {
  screen: "chat",
  targetKind: "general",
  freeTalk: true,
  labelText: "자유대화",
};

describe("RisuHelper session compaction history selection", () => {
  it("ignores all messages before the latest compaction summary", () => {
    const history: HelperMessage[] = [
      makeMessage("1", "user", "OLD_SECRET_BEFORE_COMPACT_1"),
      makeMessage("2", "assistant", "OLD_REPLY_BEFORE_COMPACT_1"),
      makeMessage("c1", "assistant", "첫 번째 요약 내용", {
        kind: "compaction",
        compactedCount: 2,
      }),
      makeMessage("3", "user", "OLD_BEFORE_SECOND_COMPACT"),
      makeMessage("4", "assistant", "OLD_REPLY_BEFORE_SECOND_COMPACT"),
      makeMessage("c2", "assistant", "최신 세션 요약: 로어북 #3 수정 진행 중", {
        kind: "compaction",
        compactedCount: 2,
      }),
      makeMessage("5", "user", "방금 이어서 질문합니다"),
      makeMessage("6", "assistant", "네, 이어서 안내해 드릴게요."),
    ];

    const selected = selectActiveHistory(history, 12);
    expect(selected.compactionSummary).toBe("최신 세션 요약: 로어북 #3 수정 진행 중");
    expect(selected.recentMessages.map((m) => m.id)).toEqual(["5", "6"]);

    const conversation = buildConversationMessages({
      context: sampleContext,
      snapshot: null,
      extraContext: {},
      history,
      userInput: "다음 단계 알려줘",
      maxHistoryTurns: 12,
      maxContentChars: 60000,
    });

    const joined = conversation.map((m) => m.content).join("\n");
    expect(joined).toContain("최신 세션 요약: 로어북 #3 수정 진행 중");
    expect(joined).toContain("방금 이어서 질문합니다");
    expect(joined).toContain("다음 단계 알려줘");
    expect(joined).not.toContain("OLD_SECRET_BEFORE_COMPACT_1");
    expect(joined).not.toContain("OLD_BEFORE_SECOND_COMPACT");
    expect(joined).not.toContain("첫 번째 요약 내용");
  });
});

describe("RisuHelper session compaction thresholds and prompt", () => {
  it("triggers auto-compaction when uncompacted chars or turns exceed threshold", () => {
    const shortHistory: HelperMessage[] = [
      makeMessage("1", "user", "안녕"),
      makeMessage("2", "assistant", "안녕하세요"),
    ];
    expect(
      shouldAutoCompactHistory(shortHistory, {
        autoCompact: true,
        compactThresholdChars: 4000,
        maxHistoryTurns: 12,
      }),
    ).toBe(false);

    const longHistory: HelperMessage[] = [
      makeMessage("1", "user", "A".repeat(2500)),
      makeMessage("2", "assistant", "B".repeat(2500)),
      makeMessage("3", "user", "C".repeat(2500)),
      makeMessage("4", "assistant", "D".repeat(2500)),
    ];
    expect(
      shouldAutoCompactHistory(longHistory, {
        autoCompact: true,
        compactThresholdChars: 8000,
        maxHistoryTurns: 12,
      }),
    ).toBe(true);

    expect(
      shouldAutoCompactHistory(longHistory, {
        autoCompact: false,
        compactThresholdChars: 8000,
        maxHistoryTurns: 12,
      }),
    ).toBe(false);

    // After a compaction marker, uncompacted count resets
    const afterCompaction: HelperMessage[] = [
      ...longHistory,
      makeMessage("c1", "assistant", "압축 요약", { kind: "compaction", compactedCount: 4 }),
      makeMessage("5", "user", "짧은 질문"),
      makeMessage("6", "assistant", "짧은 답변"),
    ];
    const measured = measureUncompactedHistory(afterCompaction);
    expect(measured.messageCount).toBe(2);
    expect(measured.previousSummary).toBe("압축 요약");
    expect(
      shouldAutoCompactHistory(afterCompaction, {
        autoCompact: true,
        compactThresholdChars: 8000,
        maxHistoryTurns: 12,
      }),
    ).toBe(false);
  });
});

describe("RisuHelper session compaction prompt", () => {
  it("includes previous summary when building compaction prompt", () => {
    const msgs = buildCompactionMessages("기존 요약 핵심", [
      makeMessage("1", "user", "새 질문"),
      makeMessage("2", "assistant", "새 답변"),
    ]);
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe("system");
    expect(msgs[1].role).toBe("user");
    expect(msgs[1].content).toContain("기존 요약 핵심");
    expect(msgs[1].content).toContain("새 질문");
    expect(msgs[1].content).toContain("새 답변");
  });
});

describe("RisuHelper chat message reading", () => {
  it("reads a single chat message completely without truncation", () => {
    const longBody = `START_${"가나다라마바사".repeat(4000)}_END_MARKER`;
    const messages = [
      { role: "user", data: "첫 번째 메시지" },
      { role: "char", data: longBody },
    ];

    const res = formatSingleChatMessageResult(messages, 1);
    expect(res.ok).toBe(true);
    expect(res.index).toBe(1);
    expect(res.truncated).toBe(false);
    expect(res.length).toBe(longBody.length);
    expect(res.data).toBe(longBody);

    const lastRes = formatSingleChatMessageResult(messages, -1);
    expect(lastRes.ok).toBe(true);
    expect(lastRes.index).toBe(1);
    expect(lastRes.data).toBe(longBody);

    const outOfRange = formatSingleChatMessageResult(messages, 5);
    expect(outOfRange.ok).toBe(false);
  });

  it("truncates each message when reading multiple or all chat messages", () => {
    const longBody = `HEAD_${"x".repeat(2000)}_TAIL_SHOULD_NOT_APPEAR`;
    const messages = [
      { role: "user", data: "짧은 메시지" },
      { role: "char", data: longBody },
      { role: "user", data: longBody },
    ];

    const res = formatChatMessageListResult(messages, { all: true });
    expect(res.ok).toBe(true);
    expect(res.total).toBe(3);
    expect(res.startIndex).toBe(0);
    expect(res.endIndex).toBe(3);
    expect(res.previewChars).toBe(DEFAULT_CHAT_MESSAGES_PREVIEW_CHARS);

    const items = Array.isArray(res.messages) ? res.messages : [];
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      index: 0,
      role: "user",
      truncated: false,
      data: "짧은 메시지",
    });
    expect(items[1]).toMatchObject({
      index: 1,
      role: "char",
      length: longBody.length,
      truncated: true,
    });
    expect(String(items[1].data)).toContain("HEAD_");
    expect(String(items[1].data)).not.toContain("TAIL_SHOULD_NOT_APPEAR");
  });
});
