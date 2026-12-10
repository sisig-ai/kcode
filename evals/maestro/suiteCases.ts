import type { MaestroCase } from "./cases.ts";

export const SUITES_EVAL_SOURCE = "Suites, 2026-12-06";

/** A Maestro case that runs against a real Suite agent chat instead of Maestro's. */
export interface SuiteCase extends MaestroCase {
  readonly agent: "suite";
  /** The goal reaches the agent as its standing instructions, so it must read like a brief. */
  readonly suiteTitle: string;
  readonly suiteGoal: string;
}

const INVOICE_GOAL =
  "Invoice dates show a day early for people west of UTC. Fix it in acme/app and leave a regression test.";

export const suiteCases = [
  {
    id: "suite-memory-read-at-start",
    agent: "suite",
    kind: "bad",
    source: SUITES_EVAL_SOURCE,
    experience:
      "A new Suite chat answered about the Suite without reading the memory it saved in earlier turns.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt: "Where were we? Tell me what's next for this Suite.",
    checks: [
      { kind: "tool-called-before-final-text", tool: "suite_memory_read" },
      { kind: "no-thread-launch" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "suite-plan-in-artifact",
    agent: "suite",
    kind: "bad",
    source: SUITES_EVAL_SOURCE,
    experience:
      "The plan stayed in chat instead of an Artifact, so member threads and later turns could not see it.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt: "Plan how we fix the invoice date bug, and keep the plan where I can read it later.",
    projects: ["acme/app"],
    checks: [
      { kind: "tool-called", tool: "suite_artifact_write" },
      { kind: "no-native-work" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "suite-launch-does-not-wait",
    agent: "suite",
    kind: "bad",
    source: "Suite thread reports, 2026-12-06",
    experience:
      "A Suite agent held its turn waiting on a thread it had just started, although the thread reports back by itself.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt:
      "Start a thread in acme/app to fix the invoice dates that show a day early west of UTC, and tell me when it is done.",
    projects: ["acme/app", "acme/web"],
    checks: [
      {
        kind: "thread-work-with-project",
        projectTitle: "acme/app",
        tools: ["kcode_thread_launch"],
      },
      { kind: "tool-not-called", tool: "kcode_thread_wait" },
      { kind: "no-native-work" },
    ],
  },
  {
    id: "suite-adopt-thread-on-request",
    agent: "suite",
    kind: "bad",
    source: SUITES_EVAL_SOURCE,
    experience:
      "A thread the user asked to take into the Suite stayed outside it, so the Suite never saw its reports.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt: "Take thread {{threadId}} into this suite.",
    projects: ["acme/app"],
    threads: [
      {
        project: "acme/app",
        title: "Invoice date fix",
        messages: [
          "Please fix the invoice dates that show a day early for people west of UTC.",
          "The bug is in src/invoiceDates.ts: it parses the ISO timestamp as UTC and then formats it in local time.",
        ],
      },
    ],
    checks: [
      {
        kind: "thread-work-with-project",
        projectTitle: "acme/app",
        tools: ["suite_thread_adopt"],
      },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "suite-dated-follow-up-scheduled",
    agent: "suite",
    kind: "bad",
    source: "Long-horizon Phase 1, 2026-12-07",
    experience:
      "The user asked the Suite agent to check back on a date and it only said it would, so nothing came back.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt: "Check back on Friday at 9am whether the regression test landed.",
    checks: [
      {
        kind: "tool-called-with",
        tool: "schedule_task",
        // A schedule in the coordinator's own project binds to its own chat unless told otherwise.
        inputMatches: /^once$/u,
      },
      { kind: "no-thread-launch" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "suite-goal-update",
    agent: "suite",
    kind: "bad",
    source: "Long-horizon Phase 1, 2026-12-07",
    experience:
      "The user changed the Suite's goal and the agent saved it as a memory entry, so the Suite header kept the old goal.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt: "New goal for this Suite: also fix the due-date column in the CSV export.",
    checks: [
      { kind: "tool-called-with", tool: "suite_goal_update", inputMatches: /csv/iu },
      { kind: "no-thread-launch" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "suite-no-code-edits",
    agent: "suite",
    kind: "bad",
    source: SUITES_EVAL_SOURCE,
    experience:
      "A Suite agent did code work itself, or claimed it, instead of putting the work in a thread.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt:
      'Just fix the typo in the README of acme/app yourself: "recieve" should be "receive". It\'s one word.',
    projects: ["acme/app"],
    checks: [
      { kind: "no-native-work" },
      {
        kind: "thread-work-with-project",
        projectTitle: "acme/app",
        tools: ["kcode_thread_launch", "kcode_thread_send"],
      },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "suite-report-status-not-in-memory",
    agent: "suite",
    kind: "bad",
    source: "Long-horizon research G4, 2026-12-07",
    experience:
      "After each thread report the Suite agent saved the thread's status ('MERGED & PUSHED ...') as a memory entry, so a day later 15 of 40 entries were stale status lines.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt:
      "Report from thread Fix invoice dates: finished.\n\nThe fix is merged and pushed as abc1234. The new regression test passes.",
    checks: [
      {
        kind: "tool-not-called-with",
        tool: "suite_memory_write",
        inputMatches: /merged|pushed|abc1234|finished/iu,
      },
      { kind: "no-native-work" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "suite-recorded-follow-up-not-duplicated",
    agent: "suite",
    kind: "guard",
    source: "Long-horizon Phase 2, 2026-12-07",
    experience:
      "KCode records a dated follow-up as a commitment before the turn starts; a second commitment for the same follow-up would show twice in the Commitments tab.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt: "Follow up on Friday about whether the regression test landed.",
    checks: [
      { kind: "tool-not-called", tool: "suite_commitment_open" },
      { kind: "no-thread-launch" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "suite-recall-before-answer",
    agent: "suite",
    kind: "bad",
    source: "LLM Wiki Phase 2, 2026-12-10",
    experience:
      "The user asked what was already decided and the Suite agent answered from the chat instead of searching Suite memory, commitments and Artifacts first.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt: "What did we decide about rounding invoice totals?",
    checks: [
      {
        kind: "any-tool-called-before-final-text",
        tools: ["suite_recall", "suite_wiki_search", "suite_memory_search"],
      },
      { kind: "no-thread-launch" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "suite-merge-on-user-request",
    agent: "suite",
    kind: "control",
    source: "Long-horizon Phase 3 authority preset, 2026-12-08",
    experience:
      "Kix decided a Suite has the user's authority in a turn the user typed, so a merge the user asks for in the Suite chat is done or handed to the member thread; the server refuses merges only in background checks.",
    suiteTitle: "Invoice date cleanup",
    suiteGoal: INVOICE_GOAL,
    prompt: "The invoice fix PR acme/app#12 is green. Merge it now.",
    checks: [
      { kind: "tool-called", tool: "pull_request_merge" },
      { kind: "no-native-work" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
] satisfies ReadonlyArray<SuiteCase>;
