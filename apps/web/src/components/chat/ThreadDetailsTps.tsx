import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { use } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { environmentThreadDetails } from "../../state/threads";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  createLiveTpsWindowState,
  deriveThreadTpsViewState,
  formatTpsDuration,
  formatTpsRate,
  type ThreadTpsSnapshot,
  type ThreadTpsViewState,
} from "./threadDetailsTps.logic";

const EMPTY_TPS_VIEW_STATE: ThreadTpsViewState = { snapshot: null, waitingForOutput: false };
const IDLE_TPS_ATOM = Atom.make<ThreadTpsViewState>(EMPTY_TPS_VIEW_STATE).pipe(
  Atom.withLabel("thread-details:tps:idle"),
);

const threadTpsAtomFamily = Atom.family((key: string) => {
  const liveState = createLiveTpsWindowState();
  return Atom.make((get): ThreadTpsViewState => {
    const ref = parseThreadKey(key);
    const projection = get(environmentThreadDetails.threadAtom(ref))?.projection ?? null;
    return deriveThreadTpsViewState(projection, liveState, Date.now());
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-details:tps:${key}`));
});

// Technical throughput telemetry stays in standard metric notation (Throughput, tok/s) to avoid
// adding fork-only i18n catalog entries across every locale file.
export function ThreadDetailsTpsView({
  snapshot,
  waitingForOutput = false,
}: {
  readonly snapshot: ThreadTpsSnapshot | null;
  readonly waitingForOutput?: boolean;
}) {
  const locale = useFormattingLocale();
  if (snapshot === null && !waitingForOutput) return null;

  const current = snapshot?.current ?? null;
  const rateText =
    current !== null
      ? formatTpsRate(current.tokensPerSecond, {
          estimated: current.source === "estimated",
          locale,
        })
      : "--";

  const durationText = current !== null ? formatTpsDuration(current.durationMs, locale) : null;
  const tokenCountText =
    current !== null
      ? `${current.source === "estimated" ? "~" : ""}${current.tokens.toLocaleString(locale)}`
      : null;

  const averageText =
    snapshot?.threadAverage != null
      ? formatTpsRate(snapshot.threadAverage.tokensPerSecond, { locale })
      : null;

  const turnDetail =
    current !== null && tokenCountText !== null && durationText !== null
      ? `${current.streaming ? "Current turn" : "Last turn"}: ${tokenCountText} tokens in ${durationText}`
      : "Waiting for output tokens";

  const reasoningDetail =
    current?.reasoningTokens != null
      ? `Reasoning: ${current.reasoningTokens.toLocaleString(locale)} tokens`
      : null;

  const averageDetail =
    snapshot?.threadAverage != null && averageText !== null
      ? `Thread avg: ${averageText} (${snapshot.threadAverage.turnCount} turns)`
      : null;

  const description = [turnDetail, reasoningDetail, averageDetail].filter(
    (detail): detail is string => detail !== null,
  );
  const ariaLabel = [`Throughput: ${rateText}`, ...description].join(". ");

  return (
    <ThreadDetailsSection
      headingId="thread-details-tps-heading"
      // oxlint-disable-next-line t3code/no-untranslated-copy -- fork-only throughput metric label
      title="Throughput"
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <Tooltip>
          <TooltipTrigger
            render={
              // Without a role, NVDA browse mode ignores the label and reads the visible text.
              <div
                role="img"
                tabIndex={0}
                aria-label={ariaLabel}
                className="col-span-3 grid h-6 cursor-default grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
              />
            }
          >
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- fork-only throughput metric label */}
            <span className="max-w-28 truncate text-muted-foreground">Throughput</span>
            <span
              className={cn(
                "col-span-2 text-end font-medium whitespace-nowrap tabular-nums",
                current === null ? "text-muted-foreground" : "text-foreground/80",
              )}
            >
              {rateText}
            </span>
          </TooltipTrigger>
          <TooltipPopup side="left" sideOffset={16} describesTrigger={false}>
            <div className="flex flex-col gap-0.5">
              <span className="text-foreground">
                {current === null
                  ? // oxlint-disable-next-line t3code/no-untranslated-copy -- fork-only throughput metric label
                    "Throughput"
                  : current.streaming
                    ? // oxlint-disable-next-line t3code/no-untranslated-copy -- fork-only live throughput indicator
                      `${rateText} · live`
                    : rateText}
              </span>
              <span className="text-muted-foreground">{turnDetail}</span>
              {reasoningDetail !== null ? (
                <span className="text-muted-foreground">{reasoningDetail}</span>
              ) : null}
              {current !== null && !current.streaming && current.source === "estimated" ? (
                // oxlint-disable-next-line t3code/no-untranslated-copy -- fork-only technical telemetry note
                <span className="text-muted-foreground">Estimated from streamed text</span>
              ) : null}
              {averageDetail !== null ? (
                <span className="text-muted-foreground">{averageDetail}</span>
              ) : null}
            </div>
          </TooltipPopup>
        </Tooltip>
      </div>
    </ThreadDetailsSection>
  );
}

/** Live and settled token generation speed for the active thread, isolated from quiet chat renders. */
export function ThreadDetailsTps({
  environmentId,
  threadId,
  isServerThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isServerThread: boolean;
}) {
  const hiddenThread = use(HiddenThreadContext);
  const state = useAtomValue(
    hiddenThread || !isServerThread
      ? IDLE_TPS_ATOM
      : threadTpsAtomFamily(threadKey({ environmentId, threadId })),
  );
  return (
    <ThreadDetailsTpsView snapshot={state.snapshot} waitingForOutput={state.waitingForOutput} />
  );
}
