import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderGoal,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type {
  AcpAdapterExtensionContext,
  AcpAdapterFlavor,
} from "@t3tools/provider-acp/server/adapter";
import * as Schema from "effect/Schema";

const isForm = Schema.is(
  Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }),
);
const choice = Schema.Struct({
  const: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
});
const isQuestion = Schema.is(
  Schema.Struct({
    title: TrimmedNonEmptyString,
    description: Schema.optional(Schema.String),
    type: Schema.Literal("string"),
    oneOf: Schema.Array(choice),
  }),
);
const isCompanion = Schema.is(
  Schema.Struct({ type: Schema.Literal("string"), title: Schema.Literal("Other (type your own)") }),
);

/** OMP askDialog pairs qN choices with qN__other and puts the question in title. */
export const extractOmpElicitationForm: NonNullable<AcpAdapterFlavor["extractElicitationForm"]> = (
  request,
) => {
  if (request.mode !== "form" || !isForm(request.requestedSchema)) return undefined;
  const { properties } = request.requestedSchema;
  const questions: OrchestrationV2UserInputQuestion[] = [];
  for (const [id, field] of Object.entries(properties)) {
    if (!/^q\d+$/.test(id)) continue;
    if (!isQuestion(field) || !isCompanion(properties[`${id}__other`])) return undefined;
    const choices = field.oneOf;
    if (choices.length === 0) return undefined;
    questions.push({
      id,
      header: field.description?.trim() || `Question ${questions.length + 1}`,
      question: field.title,
      options: choices.map((option) => ({
        label: option.title,
        value: option.const,
        description: option.description?.trim() || option.title,
      })),
    });
  }
  // Do not hide unknown fields or partially reinterpret a different form.
  if (questions.length === 0 || Object.keys(properties).length !== questions.length * 2)
    return undefined;
  return {
    questions,
    respond: (answers) => {
      const content: Record<string, string> = {};
      for (const question of questions) {
        const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
        if (answer === undefined) continue;
        if (typeof answer !== "string" || !answer.trim()) return { action: "cancel" };
        if (question.options.some((option) => option.value === answer))
          content[question.id] = answer;
        else content[`${question.id}__other`] = answer;
      }
      return { action: "accept", content };
    },
  };
};

const OmpGoalPayload = Schema.Struct({
  objective: TrimmedNonEmptyString,
  status: Schema.Literals(["active", "paused", "budget-limited", "complete", "dropped"]),
  tokensUsed: Schema.optional(Schema.Number),
  tokenBudget: Schema.optional(Schema.NullOr(Schema.Number)),
  timeUsedSeconds: Schema.optional(Schema.Number),
});

const OmpGoalUpdateNotification = Schema.Struct({
  sessionId: Schema.String,
  goal: Schema.NullOr(OmpGoalPayload),
});

function toNonNegativeInt(value: number): typeof NonNegativeInt.Type {
  return NonNegativeInt.make(Math.max(0, Math.floor(value)));
}

export function normalizeOmpGoalPayload(
  payload: typeof OmpGoalPayload.Type | null,
): OrchestrationV2ProviderGoal | null {
  if (payload === null || payload.status === "dropped") return null;
  const status = payload.status === "budget-limited" ? "budget_limited" : payload.status;
  return {
    objective: payload.objective,
    status,
    ...(payload.tokensUsed !== undefined && Number.isFinite(payload.tokensUsed)
      ? { tokensUsed: toNonNegativeInt(payload.tokensUsed) }
      : {}),
    ...(payload.tokenBudget !== undefined
      ? {
          tokenBudget:
            payload.tokenBudget !== null && Number.isFinite(payload.tokenBudget)
              ? toNonNegativeInt(payload.tokenBudget)
              : null,
        }
      : {}),
    ...(payload.timeUsedSeconds !== undefined && Number.isFinite(payload.timeUsedSeconds)
      ? { timeUsedSeconds: toNonNegativeInt(payload.timeUsedSeconds) }
      : {}),
  };
}

/** OMP reports native `/goal` lifecycle changes through `_omp/goal/update`. */
export function registerOmpAcpExtensions(context: AcpAdapterExtensionContext) {
  return context.runtime.handleExtNotification(
    "_omp/goal/update",
    OmpGoalUpdateNotification,
    (notice) =>
      context.reportGoal({
        sessionId: notice.sessionId,
        goal: normalizeOmpGoalPayload(notice.goal),
      }),
  );
}
