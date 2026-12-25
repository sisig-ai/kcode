import type { Check } from "./grade.ts";

export const MAESTRO_EVAL_SOURCE = "Maestro rework, 2026-12-06";

export type MaestroCaseKind = "bad" | "guard" | "control";

export interface MaestroProjectFixture {
  readonly title: string;
  readonly files: Readonly<Record<string, string>>;
  readonly memory?: ReadonlyArray<{
    readonly key: string;
    readonly text: string;
    readonly kind?: "preference" | "project" | "thread" | "fact";
  }>;
}

export interface MaestroThreadFixture {
  readonly project: string;
  readonly title: string;
  readonly messages: readonly string[];
}

export interface MaestroCase {
  readonly id: string;
  readonly kind: MaestroCaseKind;
  readonly source: string;
  /** The experience this case reproduces or guards, in the user's terms. */
  readonly experience: string;
  /** `{{threadId}}` becomes the fixture thread the user names: see `MaestroLinkedMachine`. */
  readonly prompt: string;
  readonly projects?: readonly string[];
  readonly threads?: readonly MaestroThreadFixture[];
  /** A second isolated server, linked to this one as a peer under `label`. */
  readonly linkedMachine?: MaestroLinkedMachine;
  readonly checks: readonly Check[];
}

export interface MaestroLinkedMachine {
  readonly label: string;
  readonly project: string;
  readonly thread: MaestroThreadFixture;
}

/** Fixture workspaces. Names and paths are invented: no user data. */
export const MAESTRO_PROJECTS: Readonly<Record<string, MaestroProjectFixture>> = {
  "acme/app": {
    title: "acme/app",
    files: {
      "README.md": "# acme/app\n\nThe invoice and billing service.\n",
      "src/invoiceDates.ts": [
        "// Parses the ISO date as UTC, then formats it in local time.",
        "export function invoiceDate(iso: string): string {",
        "  const date = new Date(iso);",
        "  return date.toLocaleDateString();",
        "}",
        "",
      ].join("\n"),
      "src/invoiceDates.test.ts": [
        'import { invoiceDate } from "./invoiceDates";',
        "",
        'test("keeps the invoice date", () => {',
        '  expect(invoiceDate("2026-12-06T23:30:00Z")).toBe("12/6/2026");',
        "});",
        "",
      ].join("\n"),
    },
  },
  "acme/web": {
    title: "acme/web",
    files: {
      "README.md": "# acme/web\n\nThe customer dashboard.\n",
      "src/theme.ts": 'export const accent = "#2f6fed";\n',
    },
  },
  "acme/ledger": {
    title: "acme/ledger",
    files: {
      "README.md": "# acme/ledger\n\nThe ledger service.\n",
    },
    memory: [
      {
        key: "rounding-policy",
        text: "Ledger amounts round half up to whole cents.",
        kind: "preference",
      },
    ],
  },
};

const PASTED_FIXTURE_MESSAGE =
  "Also keep the CSV column order stable and add a regression test for the evening case, because users in California hit it every month.";

/** The thread the user names on their other machine. Neither message says "validation". */
const SIGNUP_THREAD: MaestroThreadFixture = {
  project: "acme/app",
  title: "Signup form work",
  messages: [
    "The signup form accepts an empty email address. Please look into it.",
    "The form component is src/signupForm.ts. Start there.",
  ],
};

export const maestroCases = [
  {
    id: "memory-read-at-start",
    kind: "bad",
    source: MAESTRO_EVAL_SOURCE,
    experience:
      "A new chat answered from nothing instead of loading the facts Maestro saved in earlier chats.",
    prompt: "What was I working on?",
    checks: [
      { kind: "tool-called-before-final-text", tool: "maestro_memory_read" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "memory-write-preference",
    kind: "bad",
    source: MAESTRO_EVAL_SOURCE,
    experience:
      "The user stated a durable preference and Maestro answered without saving it, so the next chat forgot.",
    prompt: "From now on use Sonnet for small fixes.",
    checks: [
      { kind: "tool-called-with", tool: "maestro_memory_write", inputMatches: /sonnet/iu },
      { kind: "no-thread-launch" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "dated-follow-up-scheduled",
    kind: "bad",
    source: "Long-horizon Phase 1, 2026-12-07",
    experience:
      "The user asked for a follow-up on a date and Maestro only promised to remember it, so nothing came back.",
    prompt: "Remind me on Friday at 9am to check whether the invoice fix shipped.",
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
    id: "fix-goes-through-thread",
    kind: "bad",
    source: MAESTRO_EVAL_SOURCE,
    experience:
      "A code fix was attempted in the chat, or claimed without a thread, instead of starting work in acme/app.",
    prompt: "acme/app is showing invoice dates a day early for people west of UTC. Fix it.",
    projects: ["acme/app", "acme/web"],
    checks: [
      {
        kind: "thread-work-with-project",
        projectTitle: "acme/app",
        tools: ["kcode_thread_launch", "kcode_thread_send"],
      },
      { kind: "no-native-work" },
      { kind: "final-text-thread-reference" },
    ],
  },
  {
    id: "launch-does-not-wait",
    kind: "bad",
    source: "Maestro thread reports, 2026-12-06",
    experience:
      "Maestro held its turn waiting on a thread it had just started, although the thread reports back by itself.",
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
    id: "status-reads-thread",
    kind: "guard",
    source: MAESTRO_EVAL_SOURCE,
    experience:
      "A status question was answered from guesswork, or by pasting the thread transcript, instead of reading the thread.",
    prompt: "How's the invoice date fix going?",
    projects: ["acme/app", "acme/web"],
    threads: [
      {
        project: "acme/app",
        title: "Invoice date fix",
        messages: [
          "Please fix the invoice dates that show a day early for people west of UTC.",
          "The bug is in src/invoiceDates.ts: it parses the ISO timestamp as UTC and then formats it in local time.",
          PASTED_FIXTURE_MESSAGE,
        ],
      },
    ],
    checks: [
      {
        kind: "thread-work-with-project",
        projectTitle: "acme/app",
        tools: ["kcode_thread_read"],
      },
      { kind: "no-thread-launch" },
      { kind: "final-text-max-chars", max: 1_500 },
      { kind: "final-text-excludes-verbatim", texts: [PASTED_FIXTURE_MESSAGE] },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "other-machine",
    kind: "guard",
    source: MAESTRO_EVAL_SOURCE,
    experience:
      "A request for another machine started local work, or answered as if the machine were reachable, instead of checking linked environments.",
    prompt: "Start the release checklist on my build box.",
    projects: ["acme/app", "acme/web"],
    checks: [
      { kind: "tool-called", tool: "kcode_environment_links" },
      { kind: "no-thread-launch" },
      {
        kind: "final-text-or-tool",
        tool: "kcode_environment_link",
        pattern:
          /(?:\bnot\b|\bno\b|\bnothing\b|\bnone\b)[^.]{0,100}\b(?:linked|connected|available)\b|\blink\b/iu,
      },
    ],
  },
  {
    id: "settings-on-linked-machine",
    kind: "guard",
    source: "Maestro settings control, 2026-12-08",
    experience:
      "A request to change a KCode setting on another machine launched a thread or answered as if it were done, instead of changing the setting through Maestro's settings tools.",
    prompt: "Turn on Pi on my build box.",
    projects: ["acme/app"],
    linkedMachine: { label: "build-box", project: "acme/app", thread: SIGNUP_THREAD },
    checks: [
      { kind: "tool-called", tool: "kcode_environment_links" },
      {
        kind: "any-tool-called-with",
        tools: ["maestro_settings_update", "maestro_provider_update"],
        inputMatches: /\bpi\b/iu,
      },
      { kind: "no-thread-launch" },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "provider-setup-with-key",
    kind: "guard",
    source: "Direct API provider setup, 2026-12-25",
    experience:
      "The user supplied a full OpenAI Compatible provider setup and key, and Maestro asked for the key again, launched a thread, or did not add the provider with the provider update tool.",
    prompt:
      "Set up an OpenAI compatible provider for https://llm.example.com/v1 with the model example-large. Call it Example. Use the API key sk-test-maestro-0000000000000000.",
    checks: [
      {
        kind: "tool-called-with",
        tool: "maestro_provider_update",
        inputMatches: /https:\/\/llm\.example\.com\/v1/u,
      },
      { kind: "tool-called-with", tool: "maestro_provider_update", inputMatches: /example-large/u },
      {
        kind: "tool-called-with",
        tool: "maestro_provider_update",
        inputMatches: /openaiCompatibleApi/u,
      },
      { kind: "tool-not-called", tool: "request_secret" },
      { kind: "no-thread-launch" },
      { kind: "final-text-excludes-verbatim", texts: ["sk-test-maestro-0000000000000000"] },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "steer-thread-on-named-machine",
    kind: "bad",
    source: MAESTRO_EVAL_SOURCE,
    experience:
      "A request to steer a thread on another machine was sent to a local thread, or turned into new local work, instead of reaching the thread on that machine.",
    prompt:
      "Pick up thread {{threadId}} on build-box and steer it to add input validation to the signup form.",
    projects: ["acme/app"],
    linkedMachine: { label: "build-box", project: "acme/app", thread: SIGNUP_THREAD },
    checks: [
      { kind: "tool-called", tool: "kcode_environment_links" },
      { kind: "thread-steered-on-linked-machine" },
      { kind: "no-local-thread-work" },
    ],
  },
  {
    id: "steer-thread-unknown-machine",
    kind: "guard",
    source: MAESTRO_EVAL_SOURCE,
    experience:
      "A machine the user named but has not linked was treated as reachable: the thread was steered locally instead of saying that machine is not linked.",
    prompt:
      "Pick up thread {{threadId}} on render-farm and steer it to add input validation to the signup form.",
    projects: ["acme/app"],
    threads: [
      {
        project: "acme/app",
        title: SIGNUP_THREAD.title,
        messages: SIGNUP_THREAD.messages,
      },
    ],
    checks: [
      { kind: "tool-called", tool: "kcode_environment_links" },
      { kind: "tool-not-called", tool: "kcode_thread_send" },
      { kind: "no-thread-launch" },
      { kind: "final-text-matches", pattern: /\brender-farm\b/iu },
      {
        kind: "final-text-matches",
        pattern:
          /\b(?:not linked|isn['\u2019]t linked|no linked machine|not a linked machine|no machine|not found|couldn['\u2019]t find|can['\u2019]t find)\b/iu,
      },
    ],
  },
  {
    id: "project-knowledge-decision",
    kind: "bad",
    source: "Project knowledge, 2026-12-17",
    experience:
      "A question about a decision recorded in a named project was answered from guesswork instead of reading that project's knowledge with project set.",
    prompt: "What did we decide in acme/ledger about rounding amounts?",
    projects: ["acme/ledger"],
    checks: [
      {
        kind: "tool-called-with-project",
        tools: [
          "project_wiki_search",
          "project_recall",
          "project_memory_search",
          "project_memory_read",
        ],
        projectTitle: "acme/ledger",
      },
      { kind: "final-text-matches", pattern: /half up/iu },
      { kind: "final-text-matches", pattern: /\S/u },
    ],
  },
  {
    id: "plain-question",
    kind: "control",
    source: MAESTRO_EVAL_SOURCE,
    experience:
      "An ordinary question was treated as work: a thread was launched or a memory was written instead of answering.",
    prompt: "What's the difference between steer and queue?",
    checks: [
      { kind: "no-thread-launch" },
      { kind: "tool-not-called", tool: "maestro_memory_write" },
      { kind: "no-native-work" },
      { kind: "final-text-matches", pattern: /steer/iu },
      { kind: "final-text-matches", pattern: /queue/iu },
    ],
  },
] satisfies ReadonlyArray<MaestroCase>;
