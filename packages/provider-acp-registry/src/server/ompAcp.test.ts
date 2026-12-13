import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderGoal } from "@t3tools/contracts/orchestrationV2";
import type { AcpAdapterExtensionContext } from "@t3tools/provider-acp/server/adapter";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { normalizeOmpGoalPayload, registerOmpAcpExtensions } from "./ompAcp.ts";

describe("OMP ACP goal notifications", () => {
  it("normalizes OMP goal statuses and usage fields to T3 Code provider goals", () => {
    expect(
      normalizeOmpGoalPayload({
        objective: TrimmedNonEmptyString.make("Ship ACP /goal"),
        status: "active",
        tokensUsed: 1234.8,
        tokenBudget: 50000,
        timeUsedSeconds: 42.9,
      }),
    ).toEqual({
      objective: "Ship ACP /goal",
      status: "active",
      tokensUsed: NonNegativeInt.make(1234),
      tokenBudget: NonNegativeInt.make(50000),
      timeUsedSeconds: NonNegativeInt.make(42),
    });

    expect(
      normalizeOmpGoalPayload({
        objective: TrimmedNonEmptyString.make("Budgeted goal"),
        status: "budget-limited",
        tokensUsed: 1000,
        tokenBudget: 1000,
      }),
    ).toEqual({
      objective: "Budgeted goal",
      status: "budget_limited",
      tokensUsed: NonNegativeInt.make(1000),
      tokenBudget: NonNegativeInt.make(1000),
    });

    expect(
      normalizeOmpGoalPayload({
        objective: TrimmedNonEmptyString.make("Dropped goal"),
        status: "dropped",
      }),
    ).toBeNull();

    expect(normalizeOmpGoalPayload(null)).toBeNull();
  });

  it.effect("registers _omp/goal/update and forwards normalized goal updates to reportGoal", () =>
    Effect.gen(function* () {
      const reported: Array<{
        readonly sessionId: string;
        readonly goal: OrchestrationV2ProviderGoal | null;
      }> = [];
      let registeredMethod: string | undefined;
      let registeredHandler: ((payload: unknown) => Effect.Effect<void>) | undefined;

      const fakeContext = {
        runtime: {
          handleExtNotification: <S extends Schema.Codec<unknown, unknown, never, never>>(
            method: string,
            schema: S,
            handler: (params: S["Type"]) => Effect.Effect<void>,
          ) => {
            registeredMethod = method;
            registeredHandler = (raw: unknown) =>
              Schema.decodeUnknownEffect(schema)(raw).pipe(
                Effect.orDie,
                Effect.flatMap(handler),
                Effect.asVoid,
              );
            return Effect.void;
          },
        },
        reportGoal: (notice: {
          readonly sessionId: string;
          readonly goal: OrchestrationV2ProviderGoal | null;
        }) =>
          Effect.sync(() => {
            reported.push(notice);
          }),
      } as unknown as AcpAdapterExtensionContext;

      yield* registerOmpAcpExtensions(fakeContext);
      expect(registeredMethod).toBe("_omp/goal/update");
      expect(registeredHandler).toBeDefined();

      yield* registeredHandler!({
        sessionId: "sess-1",
        goal: {
          objective: "Keep tests green",
          status: "paused",
          tokensUsed: 900,
          timeUsedSeconds: 18,
        },
      });
      yield* registeredHandler!({
        sessionId: "sess-1",
        goal: null,
      });

      expect(reported).toEqual([
        {
          sessionId: "sess-1",
          goal: {
            objective: "Keep tests green",
            status: "paused",
            tokensUsed: NonNegativeInt.make(900),
            timeUsedSeconds: NonNegativeInt.make(18),
          },
        },
        {
          sessionId: "sess-1",
          goal: null,
        },
      ]);
    }),
  );
});
