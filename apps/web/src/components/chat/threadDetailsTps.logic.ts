import { keptProviderTurns } from "@t3tools/client-runtime/state/context-window";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export type ThreadTpsProjectionInput = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "attempts" | "providerTurns" | "turnItems"
>;

export interface ThreadTpsTurnSample {
  readonly turnId: string;
  readonly tokens: number;
  readonly durationMs: number;
  readonly tokensPerSecond: number;
  readonly source: "reported" | "estimated";
  readonly streaming: boolean;
  readonly reasoningTokens: number | null;
}

export interface ThreadTpsSnapshot {
  readonly current: ThreadTpsTurnSample;
  readonly threadAverage: {
    readonly tokensPerSecond: number;
    readonly totalTokens: number;
    readonly totalDurationMs: number;
    readonly turnCount: number;
  } | null;
}

export interface ThreadTpsViewState {
  readonly snapshot: ThreadTpsSnapshot | null;
  readonly waitingForOutput: boolean;
}

interface LiveSamplePoint {
  readonly atMs: number;
  readonly tokens: number;
}

export interface LiveTpsWindowState {
  turnId: string | null;
  lastTokens: number;
  lastSampleAtMs: number;
  smoothedRate: number | null;
  samples: LiveSamplePoint[];
}

type Interval = readonly [start: number, end: number];

const MIN_LIVE_DURATION_MS = 250;
const MIN_LIVE_TOKENS = 4;
const LIVE_WINDOW_MS = 2_000;
const LIVE_PAUSE_RESET_MS = 1_500;
const LIVE_EWMA_ALPHA = 0.65;
const MIN_GENERATION_INTERVAL_MS = 150;
const MIN_SETTLED_DURATION_MS = 50;

const WAIT_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "user_input_request",
  "approval_request",
]);

export function createLiveTpsWindowState(): LiveTpsWindowState {
  return {
    turnId: null,
    lastTokens: 0,
    lastSampleAtMs: 0,
    smoothedRate: null,
    samples: [],
  };
}

function resetLiveTpsWindowState(state: LiveTpsWindowState, turnId: string | null): void {
  state.turnId = turnId;
  state.lastTokens = 0;
  state.lastSampleAtMs = 0;
  state.smoothedRate = null;
  state.samples = [];
}

/** Script-aware token estimate (~4 ASCII chars/tok, ~2 Cyrillic/Greek/Arabic chars/tok, ~1.25 CJK chars/tok). */
export function estimateTokensFromText(text: string): number {
  if (text.length === 0) return 0;
  let units = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) {
      units += 0.25;
    } else if (code <= 0x24f) {
      units += 0.33;
    } else if (code >= 0x370 && code <= 0x6ff) {
      units += 0.5;
    } else {
      units += 0.8;
    }
  }
  return Math.max(1, Math.round(units));
}

function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const valid = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .toSorted((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged: Interval[] = [];
  for (const [start, end] of valid) {
    const previous = merged.at(-1);
    if (previous === undefined || start > previous[1]) {
      merged.push([start, end]);
    } else if (end > previous[1]) {
      merged[merged.length - 1] = [previous[0], end];
    }
  }
  return merged;
}

function sumIntervals(intervals: readonly Interval[]): number {
  let total = 0;
  for (const [start, end] of intervals) {
    total += end - start;
  }
  return total;
}

function subtractIntervals(base: readonly Interval[], subtract: readonly Interval[]): Interval[] {
  if (base.length === 0 || subtract.length === 0) return [...base];
  const result: Interval[] = [];
  for (const [baseStart, baseEnd] of base) {
    let cursor = baseStart;
    for (const [subStart, subEnd] of subtract) {
      if (subEnd <= cursor) continue;
      if (subStart >= baseEnd) break;
      if (subStart > cursor) {
        result.push([cursor, subStart]);
      }
      cursor = Math.max(cursor, subEnd);
      if (cursor >= baseEnd) break;
    }
    if (cursor < baseEnd) {
      result.push([cursor, baseEnd]);
    }
  }
  return result;
}

function relevantProviderTurns(
  projection: ThreadTpsProjectionInput,
): readonly OrchestrationV2ProviderTurn[] {
  const activeProviderThreadId = projection.thread.activeProviderThreadId;
  return keptProviderTurns(projection)
    .filter(
      (turn) =>
        (activeProviderThreadId === null || turn.providerThreadId === activeProviderThreadId) &&
        turn.turnTokenUsage?.localCommand !== true,
    )
    .toSorted((left, right) => {
      if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
      const leftStart = left.startedAt !== null ? DateTime.toEpochMillis(left.startedAt) : 0;
      const rightStart = right.startedAt !== null ? DateTime.toEpochMillis(right.startedAt) : 0;
      return leftStart - rightStart;
    });
}

interface TurnItemMetrics {
  readonly estimatedTokens: number;
  readonly hasClippedText: boolean;
  readonly generationMs: number;
  readonly mergedGen: readonly Interval[];
  readonly waitIntervals: readonly Interval[];
}

function collectTurnItemMetrics(items: readonly OrchestrationV2TurnItem[]): TurnItemMetrics {
  let estimatedTokens = 0;
  let hasClippedText = false;
  const genIntervals: Interval[] = [];
  const waitIntervals: Interval[] = [];

  for (const item of items) {
    if (
      item.type === "assistant_message" ||
      item.type === "reasoning" ||
      item.type === "proposed_plan"
    ) {
      const text = item.type === "proposed_plan" ? item.markdown : item.text;
      estimatedTokens += estimateTokensFromText(text);
      if (item.type !== "proposed_plan" && item.textOmitted === true) {
        hasClippedText = true;
      }
      const startMs = DateTime.toEpochMillis(item.startedAt ?? item.updatedAt);
      const endMs =
        !item.streaming && item.completedAt !== null
          ? DateTime.toEpochMillis(item.completedAt)
          : DateTime.toEpochMillis(item.updatedAt);
      if (endMs > startMs) {
        genIntervals.push([startMs, endMs]);
      }
      continue;
    }

    if (WAIT_ITEM_TYPES.has(item.type)) {
      const startMs = DateTime.toEpochMillis(item.startedAt ?? item.updatedAt);
      const endMs = DateTime.toEpochMillis(item.completedAt ?? item.updatedAt);
      if (endMs > startMs) {
        waitIntervals.push([startMs, endMs]);
      }
    }
  }

  const mergedGen = mergeIntervals(genIntervals);
  return {
    estimatedTokens,
    hasClippedText,
    generationMs: sumIntervals(mergedGen),
    mergedGen,
    waitIntervals,
  };
}

function updateLiveRate(
  state: LiveTpsWindowState,
  turnId: string,
  streamedTokens: number,
  nowMs: number,
): number | null {
  if (state.turnId !== turnId) {
    resetLiveTpsWindowState(state, turnId);
  }

  if (streamedTokens <= state.lastTokens) {
    return state.smoothedRate;
  }

  if (
    state.samples.length > 0 &&
    state.lastSampleAtMs > 0 &&
    nowMs - state.lastSampleAtMs > LIVE_PAUSE_RESET_MS
  ) {
    // A tool call or model pause just ended; restart the sliding window so idle gaps never drag down TPS.
    state.samples = [{ atMs: nowMs, tokens: streamedTokens }];
  } else {
    state.samples.push({ atMs: nowMs, tokens: streamedTokens });
  }

  state.lastTokens = streamedTokens;
  state.lastSampleAtMs = nowMs;

  const cutoff = nowMs - LIVE_WINDOW_MS;
  while (state.samples.length > 2 && state.samples[1]!.atMs <= cutoff) {
    state.samples.shift();
  }

  const oldest = state.samples[0];
  const newest = state.samples.at(-1);
  if (oldest === undefined || newest === undefined) {
    return state.smoothedRate;
  }

  const dt = newest.atMs - oldest.atMs;
  const deltaTokens = newest.tokens - oldest.tokens;
  if (dt < MIN_LIVE_DURATION_MS || deltaTokens < MIN_LIVE_TOKENS) {
    return state.smoothedRate;
  }

  const instantRate = (deltaTokens * 1_000) / dt;
  const smoothed =
    state.smoothedRate === null
      ? instantRate
      : state.smoothedRate * (1 - LIVE_EWMA_ALPHA) + instantRate * LIVE_EWMA_ALPHA;
  state.smoothedRate = smoothed;
  return smoothed;
}

function measureSettledTurnSample(
  turn: OrchestrationV2ProviderTurn,
  metrics: TurnItemMetrics,
): ThreadTpsTurnSample | null {
  if (turn.status !== "completed" && turn.status !== "interrupted") {
    return null;
  }

  const { estimatedTokens, hasClippedText, generationMs, mergedGen, waitIntervals } = metrics;

  let tokens = 0;
  let source: "reported" | "estimated" = "estimated";
  let reasoningTokens: number | null = null;

  const reportedTurnOutput = turn.turnTokenUsage?.outputTokens;
  const reportedLastOutput = turn.tokenUsage?.outputTokens;

  if (
    reportedTurnOutput !== undefined &&
    Number.isFinite(reportedTurnOutput) &&
    reportedTurnOutput > 0
  ) {
    tokens = reportedTurnOutput;
    source = "reported";
    const reportedReasoning = turn.turnTokenUsage?.reasoningTokens;
    reasoningTokens =
      reportedReasoning !== undefined && Number.isFinite(reportedReasoning) && reportedReasoning > 0
        ? reportedReasoning
        : null;
  } else if (
    reportedLastOutput !== undefined &&
    Number.isFinite(reportedLastOutput) &&
    reportedLastOutput > 0
  ) {
    if (!hasClippedText && estimatedTokens > reportedLastOutput * 1.5) {
      tokens = estimatedTokens;
      source = "estimated";
    } else {
      tokens = reportedLastOutput;
      source = "reported";
      const reportedReasoning = turn.tokenUsage?.reasoningOutputTokens;
      reasoningTokens =
        reportedReasoning !== undefined &&
        Number.isFinite(reportedReasoning) &&
        reportedReasoning > 0
          ? reportedReasoning
          : null;
    }
  } else if (estimatedTokens > 0) {
    tokens = estimatedTokens;
    source = "estimated";
  } else {
    return null;
  }

  const turnStartMs = turn.startedAt !== null ? DateTime.toEpochMillis(turn.startedAt) : null;
  const turnEndMs = turn.completedAt !== null ? DateTime.toEpochMillis(turn.completedAt) : null;
  const turnDurationMs =
    turnStartMs !== null && turnEndMs !== null && turnEndMs > turnStartMs
      ? turnEndMs - turnStartMs
      : 0;

  let activeTurnMs = 0;
  if (turnDurationMs > 0 && turnStartMs !== null && turnEndMs !== null) {
    const clippedWait: Interval[] = [];
    for (const [start, end] of waitIntervals) {
      const clampedStart = Math.max(start, turnStartMs);
      const clampedEnd = Math.min(end, turnEndMs);
      if (clampedEnd > clampedStart) {
        clippedWait.push([clampedStart, clampedEnd]);
      }
    }
    const pureWaitMs = sumIntervals(subtractIntervals(mergeIntervals(clippedWait), mergedGen));
    activeTurnMs = Math.max(0, turnDurationMs - pureWaitMs);
  }

  let durationMs: number;
  if (source === "estimated") {
    durationMs =
      generationMs >= MIN_GENERATION_INTERVAL_MS
        ? generationMs
        : activeTurnMs > 0
          ? activeTurnMs
          : turnDurationMs;
  } else {
    // Prefer actual streamed decode spans so TTFT/prefill latency across tool loops never depresses TPS;
    // only fall back to activeTurnMs when output was mostly unstreamed (hidden thinking or large tool JSON).
    const hasUnstreamedOutput = !hasClippedText && tokens > Math.max(64, estimatedTokens * 2.5);
    durationMs =
      hasUnstreamedOutput || generationMs < MIN_GENERATION_INTERVAL_MS
        ? Math.max(generationMs, activeTurnMs)
        : generationMs;
  }

  if (durationMs < MIN_SETTLED_DURATION_MS) {
    return null;
  }

  return {
    turnId: turn.id,
    tokens,
    durationMs,
    tokensPerSecond: (tokens * 1_000) / durationMs,
    source,
    streaming: false,
    reasoningTokens,
  };
}

function measureRunningTurnSample(
  turn: OrchestrationV2ProviderTurn,
  metrics: TurnItemMetrics,
  liveState?: LiveTpsWindowState,
  nowMs?: number,
): ThreadTpsTurnSample | null {
  const { estimatedTokens, generationMs } = metrics;
  const liveWindowRate =
    liveState !== undefined && nowMs !== undefined
      ? updateLiveRate(liveState, turn.id, estimatedTokens, nowMs)
      : null;

  if (liveWindowRate !== null) {
    return {
      turnId: turn.id,
      tokens: estimatedTokens,
      durationMs: Math.max(generationMs, MIN_LIVE_DURATION_MS),
      tokensPerSecond: liveWindowRate,
      source: "estimated",
      streaming: true,
      reasoningTokens: null,
    };
  }

  if (generationMs < MIN_LIVE_DURATION_MS || estimatedTokens < MIN_LIVE_TOKENS) {
    return null;
  }

  return {
    turnId: turn.id,
    tokens: estimatedTokens,
    durationMs: generationMs,
    tokensPerSecond: (estimatedTokens * 1_000) / generationMs,
    source: "estimated",
    streaming: true,
    reasoningTokens: null,
  };
}

export function isThreadTurnRunning(projection: ThreadTpsProjectionInput | null): boolean {
  if (projection === null) return false;
  return relevantProviderTurns(projection).some((turn) => turn.status === "running");
}

export function deriveThreadTpsSnapshot(
  projection: ThreadTpsProjectionInput | null,
  liveState?: LiveTpsWindowState,
  nowMs?: number,
): ThreadTpsSnapshot | null {
  if (projection === null) {
    if (liveState !== undefined) resetLiveTpsWindowState(liveState, null);
    return null;
  }
  const turns = relevantProviderTurns(projection);
  if (turns.length === 0) {
    if (liveState !== undefined) resetLiveTpsWindowState(liveState, null);
    return null;
  }

  const itemsByTurnId = new Map<string, OrchestrationV2TurnItem[]>();
  for (const item of projection.turnItems) {
    if (item.providerTurnId === null) continue;
    let bucket = itemsByTurnId.get(item.providerTurnId);
    if (bucket === undefined) {
      bucket = [];
      itemsByTurnId.set(item.providerTurnId, bucket);
    }
    bucket.push(item);
  }

  const settledSamples: ThreadTpsTurnSample[] = [];
  let runningTurn: OrchestrationV2ProviderTurn | null = null;

  for (const turn of turns) {
    if (turn.status === "running") {
      runningTurn = turn;
      continue;
    }
    const metrics = collectTurnItemMetrics(itemsByTurnId.get(turn.id) ?? []);
    const sample = measureSettledTurnSample(turn, metrics);
    if (sample !== null) {
      settledSamples.push(sample);
    }
  }

  let liveSample: ThreadTpsTurnSample | null = null;
  if (runningTurn !== null) {
    const metrics = collectTurnItemMetrics(itemsByTurnId.get(runningTurn.id) ?? []);
    liveSample = measureRunningTurnSample(runningTurn, metrics, liveState, nowMs);
  } else if (liveState !== undefined) {
    resetLiveTpsWindowState(liveState, null);
  }

  const current = liveSample ?? settledSamples.at(-1) ?? null;
  if (current === null) return null;

  let threadAverage: ThreadTpsSnapshot["threadAverage"] = null;
  if (settledSamples.length >= 2) {
    let totalTokens = 0;
    let totalDurationMs = 0;
    for (const sample of settledSamples) {
      totalTokens += sample.tokens;
      totalDurationMs += sample.durationMs;
    }
    if (totalDurationMs > 0) {
      threadAverage = {
        tokensPerSecond: (totalTokens * 1_000) / totalDurationMs,
        totalTokens,
        totalDurationMs,
        turnCount: settledSamples.length,
      };
    }
  }

  return { current, threadAverage };
}

export function deriveThreadTpsViewState(
  projection: ThreadTpsProjectionInput | null,
  liveState: LiveTpsWindowState,
  nowMs: number,
): ThreadTpsViewState {
  const snapshot = deriveThreadTpsSnapshot(projection, liveState, nowMs);
  return {
    snapshot,
    waitingForOutput: snapshot === null && isThreadTurnRunning(projection),
  };
}

const decimalFormats = new Map<string, Intl.NumberFormat>();
const integerFormats = new Map<string, Intl.NumberFormat>();

function formatDecimal(value: number, locale: string | undefined): string {
  const key = locale ?? "";
  let format = decimalFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
      useGrouping: false,
    });
    decimalFormats.set(key, format);
  }
  return format.format(value);
}

function formatInteger(value: number, locale: string | undefined): string {
  const key = locale ?? "";
  let format = integerFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits: 0, useGrouping: false });
    integerFormats.set(key, format);
  }
  return format.format(value);
}

export function formatTpsRate(
  tokensPerSecond: number,
  options: { readonly estimated?: boolean; readonly locale: string | undefined },
): string {
  const prefix = options.estimated ? "~" : "";
  const formatted =
    options.estimated || tokensPerSecond >= 100
      ? formatInteger(Math.round(tokensPerSecond), options.locale)
      : formatDecimal(tokensPerSecond, options.locale);
  return `${prefix}${formatted} tok/s`;
}

export function formatTpsDuration(durationMs: number, locale: string | undefined): string {
  const totalSeconds = Math.max(0, durationMs / 1_000);
  if (totalSeconds < 60) {
    return `${formatDecimal(totalSeconds, locale)}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  if (seconds === 60) {
    return `${minutes + 1}m 0s`;
  }
  return `${minutes}m ${seconds}s`;
}
