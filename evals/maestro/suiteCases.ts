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
] satisfies ReadonlyArray<SuiteCase>;
