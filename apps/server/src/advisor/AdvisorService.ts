import {
  type AdvisorConsultInput,
  type AdvisorConsultResult,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@kcode/contracts";
import { resolveThreadAdvisor, type ThreadAdvisorResolution } from "@kcode/shared/advisor";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { turnItemText } from "../mcp/turnItemText.ts";
import { buildAdvisorPrompt } from "./advisorPrompt.ts";

/** Counters are per thread and run; old runs are dropped once the map reaches this size. */
const USE_COUNTER_CAPACITY = 256;
const DIGEST_ITEM_LIMIT = 40;
const GOAL_SCAN_LIMIT = 20;

const UNAVAILABLE_MESSAGES: Record<"off" | "unavailable" | "same-model", string> = {
  off: "The advisor is off for this thread.",
  unavailable: "The advisor model is not available.",
  "same-model": "The advisor model is the same as this thread's model.",
};

const unavailable = (reason: "off" | "unavailable" | "same-model"): AdvisorConsultResult => ({
  status: "unavailable",
  reason,
  message: UNAVAILABLE_MESSAGES[reason],
});

export class AdvisorService extends Context.Service<
  AdvisorService,
  {
    /** The advisor this thread resolves to, or why it has none. Never fails: discovery uses it. */
    readonly resolve: (threadId: ThreadId) => Effect.Effect<ThreadAdvisorResolution>;
    readonly consult: (
      threadId: ThreadId,
      input: AdvisorConsultInput,
    ) => Effect.Effect<AdvisorConsultResult>;
  }
>()("kcode/advisor/AdvisorService") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const usesRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

  const resolve = Effect.fn("AdvisorService.resolve")(function* (threadId: ThreadId) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return { active: false, reason: "unavailable" } as const;
    const settings = yield* serverSettings.getSettings;
    const providerList = yield* providers.getProviders;
    return resolveThreadAdvisor({
      thread: { advisor: shell.advisor, modelSelection: shell.modelSelection },
      settings: { advisor: settings.advisor },
      providers: providerList,
    });
  });

  const resolveOrUnavailable = Effect.fn("AdvisorService.resolveOrUnavailable")(function* (
    threadId: ThreadId,
  ) {
    return yield* resolve(threadId).pipe(
      Effect.orElseSucceed((): ThreadAdvisorResolution => ({
        active: false,
        reason: "unavailable",
      })),
    );
  });

  const countUses = (key: string) =>
    Ref.get(usesRef).pipe(Effect.map((uses) => uses.get(key) ?? 0));

  // Success only: a failed advisor call does not spend the turn's budget.
  const recordUse = (key: string) =>
    Ref.update(usesRef, (uses) => {
      const next = new Map(uses);
      next.delete(key);
      next.set(key, (uses.get(key) ?? 0) + 1);
      for (const oldest of next.keys()) {
        if (next.size <= USE_COUNTER_CAPACITY) break;
        next.delete(oldest);
      }
      return next;
    });

  const buildDigest = Effect.fn("AdvisorService.buildDigest")(function* (
    shell: OrchestrationV2ThreadShell,
    input: AdvisorConsultInput,
  ) {
    const [messages, activity, goalPage] = yield* Effect.all([
      threads.getTimelinePage(shell.id, {
        view: "messages",
        beforePosition: Number.POSITIVE_INFINITY,
        limit: DIGEST_ITEM_LIMIT,
      }),
      threads.getTimelinePage(shell.id, {
        view: "activity",
        beforePosition: Number.POSITIVE_INFINITY,
        limit: DIGEST_ITEM_LIMIT,
      }),
      threads.getTimelinePage(shell.id, {
        view: "messages",
        afterPosition: -1,
        limit: GOAL_SCAN_LIMIT,
      }),
    ]);
    const recent = [...messages.items, ...activity.items]
      .toSorted((left, right) => left.position - right.position)
      .slice(-DIGEST_ITEM_LIMIT);
    const items = recent.flatMap((row) => {
      const text = turnItemText(row.item);
      return text === null || text.trim() === "" ? [] : [{ label: row.item.type, text }];
    });
    const firstUserMessage = goalPage.items.find((row) => row.item.type === "user_message");
    return buildAdvisorPrompt({
      title: shell.title,
      goal: firstUserMessage?.item.type === "user_message" ? firstUserMessage.item.text : "",
      items,
      ...(input.question === undefined ? {} : { question: input.question }),
      ...(input.focus === undefined ? {} : { focus: input.focus }),
    });
  });

  const consult: AdvisorService["Service"]["consult"] = Effect.fn("AdvisorService.consult")(
    function* (threadId: ThreadId, input: AdvisorConsultInput) {
      const resolution = yield* resolveOrUnavailable(threadId);
      if (!resolution.active) return unavailable(resolution.reason);

      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      if (shell === null) return unavailable("unavailable");
      const key = `${threadId}:${shell.activeRunId ?? "none"}`;
      const used = yield* countUses(key);
      if (used >= resolution.maxUses) {
        return {
          status: "max_uses_exceeded",
          maxUses: resolution.maxUses,
          message: `Advisor max_uses (${resolution.maxUses}) reached for this turn. Finish the task independently.`,
        };
      }

      const project = yield* projects
        .get(shell.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const cwd = shell.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
      if (cwd === undefined) return unavailable("unavailable");

      const prompt = yield* buildDigest(shell, input).pipe(Effect.orElseSucceed(() => null));
      if (prompt === null) return unavailable("unavailable");
      const outcome = yield* textGeneration
        .generateAdvice({ cwd, prompt, modelSelection: resolution.modelSelection })
        .pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, message: error.detail }),
            onSuccess: (value) => ({ ok: true as const, advice: value.advice }),
          }),
        );
      if (!outcome.ok)
        return { status: "unavailable", reason: "unavailable", message: outcome.message };

      yield* recordUse(key);
      return {
        status: "ok",
        advisor: {
          instanceId: resolution.modelSelection.instanceId,
          model: resolution.modelSelection.model,
          displayName: resolution.displayName,
        },
        ...(input.question === undefined ? {} : { question: input.question }),
        ...(input.focus === undefined ? {} : { focus: input.focus }),
        advice: outcome.advice,
        usesRemaining: Math.max(resolution.maxUses - used - 1, 0),
      };
    },
  );

  return AdvisorService.of({
    resolve: resolveOrUnavailable,
    consult,
  });
});

export const layer = Layer.effect(AdvisorService, make);
