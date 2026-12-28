import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  createLiveTpsWindowState,
  deriveThreadTpsSnapshot,
  estimateTokensFromText,
  formatTpsDuration,
  formatTpsRate,
  isThreadTurnRunning,
  type ThreadTpsProjectionInput,
} from "./threadDetailsTps.logic";

const THREAD_ID = ThreadId.make("thread-1");
const PROVIDER_THREAD_ID = ProviderThreadId.make("provider-thread-1");
const NODE_ID = NodeId.make("node-1");

const ts = (iso: string) => DateTime.makeUnsafe(iso);

function makeTurn(
  ordinal: number,
  overrides: Partial<OrchestrationV2ProviderTurn> = {},
): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(`turn-${ordinal}`),
    providerThreadId: PROVIDER_THREAD_ID,
    nodeId: NODE_ID,
    runAttemptId: RunAttemptId.make(`attempt-${ordinal}`),
    nativeTurnRef: null,
    ordinal,
    status: "completed",
    startedAt: ts("2026-12-28T10:00:00.000Z"),
    completedAt: ts("2026-12-28T10:00:10.000Z"),
    ...overrides,
  };
}

function makeAssistantItem(
  id: string,
  providerTurnId: ProviderTurnId,
  overrides: {
    readonly text?: string;
    readonly streaming?: boolean;
    readonly startedAt?: string;
    readonly completedAt?: string | null;
    readonly updatedAt?: string;
    readonly textOmitted?: true;
  } = {},
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: THREAD_ID,
    runId: RunId.make("run-1"),
    nodeId: NODE_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: overrides.streaming ? "running" : "completed",
    title: null,
    startedAt: ts(overrides.startedAt ?? "2026-12-28T10:00:02.000Z"),
    completedAt:
      overrides.completedAt === null
        ? null
        : ts(overrides.completedAt ?? "2026-12-28T10:00:06.000Z"),
    updatedAt: ts(overrides.updatedAt ?? overrides.completedAt ?? "2026-12-28T10:00:06.000Z"),
    type: "assistant_message",
    messageId: MessageId.make(`msg-${id}`),
    text: overrides.text ?? "x".repeat(400),
    ...(overrides.textOmitted ? { textOmitted: true as const } : {}),
    streaming: overrides.streaming ?? false,
  };
}

function makeCommandItem(
  id: string,
  providerTurnId: ProviderTurnId,
  startedAt: string,
  completedAt: string,
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: THREAD_ID,
    runId: RunId.make("run-1"),
    nodeId: NODE_ID,
    providerThreadId: PROVIDER_THREAD_ID,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: "Run tests",
    startedAt: ts(startedAt),
    completedAt: ts(completedAt),
    updatedAt: ts(completedAt),
    type: "command_execution",
    input: "pnpm test",
    exitCode: 0,
  };
}

function makeProjection(
  overrides: Partial<ThreadTpsProjectionInput> = {},
): ThreadTpsProjectionInput {
  return {
    thread: {
      activeProviderThreadId: PROVIDER_THREAD_ID,
    } as ThreadTpsProjectionInput["thread"],
    runs: [],
    attempts: [],
    providerTurns: [],
    turnItems: [],
    ...overrides,
  };
}

describe("threadDetailsTps.logic", () => {
  it("returns null for an empty thread", () => {
    expect(deriveThreadTpsSnapshot(null)).toBeNull();
    expect(deriveThreadTpsSnapshot(makeProjection())).toBeNull();
    expect(isThreadTurnRunning(makeProjection())).toBe(false);
  });

  it("computes exact decode TPS excluding TTFT for a pure text turn", () => {
    const turn = makeTurn(1, {
      startedAt: ts("2026-12-28T10:00:00.000Z"),
      completedAt: ts("2026-12-28T10:00:06.000Z"),
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 1_000,
        outputTokens: 400,
        reasoningTokens: 120,
      },
    });
    // 2s TTFT followed by 4s of text streaming for 400 output tokens -> 100 tok/s
    const item = makeAssistantItem("item-1", turn.id, {
      text: "a".repeat(1_200),
      startedAt: "2026-12-28T10:00:02.000Z",
      completedAt: "2026-12-28T10:00:06.000Z",
    });

    const snapshot = deriveThreadTpsSnapshot(
      makeProjection({ providerTurns: [turn], turnItems: [item] }),
    );
    expect(snapshot).toEqual({
      current: {
        turnId: turn.id,
        tokens: 400,
        durationMs: 4_000,
        tokensPerSecond: 100,
        source: "reported",
        streaming: false,
        reasoningTokens: 120,
      },
      threadAverage: null,
    });
  });

  it("excludes tool execution waits and TTFT across tool loops when text was streamed", () => {
    const turn = makeTurn(1, {
      startedAt: ts("2026-12-28T10:00:00.000Z"),
      completedAt: ts("2026-12-28T10:00:24.000Z"),
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 2_000,
        outputTokens: 300,
      },
    });
    // 4s TTFT -> 1s reasoning -> 12s bash execution -> 4s TTFT -> 3s final answer (4s total decode -> 75 tok/s)
    const firstPart = makeAssistantItem("item-1", turn.id, {
      text: "a".repeat(300),
      startedAt: "2026-12-28T10:00:04.000Z",
      completedAt: "2026-12-28T10:00:05.000Z",
    });
    const cmd = makeCommandItem(
      "cmd-1",
      turn.id,
      "2026-12-28T10:00:05.000Z",
      "2026-12-28T10:00:17.000Z",
    );
    const answer = makeAssistantItem("item-2", turn.id, {
      text: "b".repeat(800),
      startedAt: "2026-12-28T10:00:21.000Z",
      completedAt: "2026-12-28T10:00:24.000Z",
    });

    const snapshot = deriveThreadTpsSnapshot(
      makeProjection({ providerTurns: [turn], turnItems: [firstPart, cmd, answer] }),
    );
    expect(snapshot?.current.durationMs).toBe(4_000);
    expect(snapshot?.current.tokensPerSecond).toBeCloseTo(75, 5);
  });

  it("does not inflate TPS when a turn has hidden reasoning or large tool-call arguments", () => {
    const turn = makeTurn(1, {
      startedAt: ts("2026-12-28T10:00:00.000Z"),
      completedAt: ts("2026-12-28T10:00:10.000Z"),
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 1_000,
        outputTokens: 1_000,
        reasoningTokens: 950,
      },
    });
    // Only a tiny tail streamed in 500ms after 9.5s of hidden reasoning
    const answer = makeAssistantItem("item-1", turn.id, {
      text: "Done.",
      startedAt: "2026-12-28T10:00:09.500Z",
      completedAt: "2026-12-28T10:00:10.000Z",
    });

    const snapshot = deriveThreadTpsSnapshot(
      makeProjection({ providerTurns: [turn], turnItems: [answer] }),
    );
    expect(snapshot?.current.durationMs).toBe(10_000);
    expect(snapshot?.current.tokensPerSecond).toBe(100);
  });

  it("tracks real-time sliding-window TPS during streaming and resets across tool pauses", () => {
    const liveState = createLiveTpsWindowState();
    const turn = makeTurn(1, {
      status: "running",
      startedAt: ts("2026-12-28T10:00:00.000Z"),
      completedAt: null,
    });

    // t=0ms: first burst starts at 50 tok/s (200 ASCII chars = 50 tokens per second)
    deriveThreadTpsSnapshot(
      makeProjection({
        providerTurns: [turn],
        turnItems: [
          makeAssistantItem("item-1", turn.id, {
            text: "a".repeat(20),
            streaming: true,
            startedAt: "2026-12-28T10:00:00.000Z",
            completedAt: null,
            updatedAt: "2026-12-28T10:00:00.050Z",
          }),
        ],
      }),
      liveState,
      1_000,
    );

    const slow = deriveThreadTpsSnapshot(
      makeProjection({
        providerTurns: [turn],
        turnItems: [
          makeAssistantItem("item-1", turn.id, {
            text: "a".repeat(220),
            streaming: true,
            startedAt: "2026-12-28T10:00:00.000Z",
            completedAt: null,
            updatedAt: "2026-12-28T10:00:01.000Z",
          }),
        ],
      }),
      liveState,
      2_000,
    );
    expect(slow?.current.streaming).toBe(true);
    expect(slow?.current.tokensPerSecond).toBeCloseTo(50, 1);

    // 5-second tool call pause -> sliding window resets instead of averaging the 5s idle gap
    deriveThreadTpsSnapshot(
      makeProjection({
        providerTurns: [turn],
        turnItems: [
          makeAssistantItem("item-1", turn.id, {
            text: "a".repeat(260),
            streaming: true,
            startedAt: "2026-12-28T10:00:00.000Z",
            completedAt: null,
            updatedAt: "2026-12-28T10:00:07.000Z",
          }),
        ],
      }),
      liveState,
      7_000,
    );

    // New burst streams at 120 tok/s (480 ASCII chars = 120 tokens in 1s)
    const fast = deriveThreadTpsSnapshot(
      makeProjection({
        providerTurns: [turn],
        turnItems: [
          makeAssistantItem("item-1", turn.id, {
            text: "a".repeat(740),
            streaming: true,
            startedAt: "2026-12-28T10:00:00.000Z",
            completedAt: null,
            updatedAt: "2026-12-28T10:00:08.000Z",
          }),
        ],
      }),
      liveState,
      8_000,
    );
    // EWMA blends 50 -> 120 rapidly (~95.5 tok/s on the first sample of the faster burst)
    expect(fast?.current.tokensPerSecond).toBeGreaterThan(90);
  });

  it("falls back to previous turn during short warm-up of a new running turn", () => {
    const turn1 = makeTurn(1, {
      startedAt: ts("2026-12-28T10:00:00.000Z"),
      completedAt: ts("2026-12-28T10:00:05.000Z"),
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 500,
        outputTokens: 250,
      },
    });
    const item1 = makeAssistantItem("item-1", turn1.id, {
      text: "a".repeat(1_000),
      startedAt: "2026-12-28T10:00:00.000Z",
      completedAt: "2026-12-28T10:00:05.000Z",
    });

    const turn2 = makeTurn(2, {
      status: "running",
      startedAt: ts("2026-12-28T10:01:00.000Z"),
      completedAt: null,
    });
    const warmUpItem = makeAssistantItem("item-2", turn2.id, {
      text: "Hello world!",
      streaming: true,
      startedAt: "2026-12-28T10:01:01.000Z",
      completedAt: null,
      updatedAt: "2026-12-28T10:01:01.100Z",
    });

    const warmUpProjection = makeProjection({
      providerTurns: [turn1, turn2],
      turnItems: [item1, warmUpItem],
    });
    expect(isThreadTurnRunning(warmUpProjection)).toBe(true);
    expect(deriveThreadTpsSnapshot(warmUpProjection)?.current).toMatchObject({
      turnId: turn1.id,
      tokensPerSecond: 50,
      streaming: false,
    });
  });

  it("computes thread average across settled turns and excludes rolled-back or local command turns", () => {
    const turn1 = makeTurn(1, {
      startedAt: ts("2026-12-28T10:00:00.000Z"),
      completedAt: ts("2026-12-28T10:00:04.000Z"),
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 200,
      },
    });
    const turn2 = makeTurn(2, {
      startedAt: ts("2026-12-28T10:01:00.000Z"),
      completedAt: ts("2026-12-28T10:01:06.000Z"),
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 200,
        outputTokens: 600,
      },
    });
    const localCmdTurn = makeTurn(3, {
      startedAt: ts("2026-12-28T10:02:00.000Z"),
      completedAt: ts("2026-12-28T10:02:01.000Z"),
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 10,
        outputTokens: 10,
        localCommand: true,
      },
    });
    const rolledBackTurn = makeTurn(4, {
      runAttemptId: RunAttemptId.make("attempt-rolled-back"),
      startedAt: ts("2026-12-28T10:03:00.000Z"),
      completedAt: ts("2026-12-28T10:03:02.000Z"),
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 999,
      },
    });

    const snapshot = deriveThreadTpsSnapshot(
      makeProjection({
        runs: [{ id: RunId.make("run-rb"), status: "rolled_back" } as never],
        attempts: [
          {
            id: RunAttemptId.make("attempt-rolled-back"),
            runId: RunId.make("run-rb"),
          } as never,
        ],
        providerTurns: [turn1, turn2, localCmdTurn, rolledBackTurn],
        turnItems: [
          makeAssistantItem("i1", turn1.id, {
            text: "a".repeat(800),
            startedAt: "2026-12-28T10:00:00.000Z",
            completedAt: "2026-12-28T10:00:04.000Z",
          }),
          makeAssistantItem("i2", turn2.id, {
            text: "b".repeat(2_400),
            startedAt: "2026-12-28T10:01:00.000Z",
            completedAt: "2026-12-28T10:01:06.000Z",
          }),
        ],
      }),
    );

    expect(snapshot?.current.turnId).toBe(turn2.id);
    expect(snapshot?.current.tokensPerSecond).toBe(100);
    // (200 + 600) tokens / (4 + 6) s = 80 tok/s across 2 turns
    expect(snapshot?.threadAverage).toEqual({
      tokensPerSecond: 80,
      totalTokens: 800,
      totalDurationMs: 10_000,
      turnCount: 2,
    });
  });

  it("estimates ASCII and Cyrillic token counts and formats TPS cleanly", () => {
    expect(estimateTokensFromText("")).toBe(0);
    expect(estimateTokensFromText("a".repeat(400))).toBe(100);
    expect(estimateTokensFromText("а".repeat(200))).toBe(100);

    expect(formatTpsRate(84.24, { locale: "en-US" })).toBe("84.2 tok/s");
    expect(formatTpsRate(142.7, { locale: "en-US" })).toBe("143 tok/s");
    expect(formatTpsRate(84.7, { estimated: true, locale: "en-US" })).toBe("~85 tok/s");

    expect(formatTpsDuration(4_240, "en-US")).toBe("4.2s");
    expect(formatTpsDuration(74_000, "en-US")).toBe("1m 14s");
  });
});
