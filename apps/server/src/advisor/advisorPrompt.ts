export const ADVISOR_DIGEST_MAX_CHARS = 24_000;
export const ADVISOR_DEFAULT_REQUEST = "Review my progress and plan before I proceed.";

const ADVISOR_ITEM_MAX_CHARS = 1_500;

const ADVISOR_INSTRUCTIONS = `You are a strategic advisor to a coding agent. You see a digest of its thread transcript. You cannot run tools and you cannot see anything outside this digest. Reply with concise, actionable guidance, roughly 400 to 700 tokens: the plan or the correction to make, the key risks and edge cases, what to verify, and what to stop doing. Write for the agent, not the user: no user-facing prose, no questions back. Your reply goes into the advice field.`;

interface AdvisorPromptItem {
  readonly label: string;
  readonly text: string;
}

interface AdvisorPromptInput {
  readonly title: string;
  readonly goal: string;
  readonly items: ReadonlyArray<AdvisorPromptItem>;
  readonly question?: string | undefined;
  readonly focus?: string | undefined;
}

const capped = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;

/** One line per item, oldest first, so the advisor reads the transcript in order. */
const renderItem = (item: AdvisorPromptItem): string =>
  `[${item.label}]\n${capped(item.text, ADVISOR_ITEM_MAX_CHARS)}`;

/**
 * The advisor turn's whole prompt: standing instructions, then the bounded digest and the ask.
 * Items arrive oldest-to-newest; an over-budget digest drops the oldest of them first.
 */
export function buildAdvisorPrompt(input: AdvisorPromptInput): string {
  const title = capped(input.title.trim(), 500);
  const goal = capped(input.goal.trim(), 4_000);
  const question = input.question?.trim();
  const focus = input.focus?.trim();
  const request =
    question === undefined || question.length === 0
      ? focus === undefined || focus.length === 0
        ? ADVISOR_DEFAULT_REQUEST
        : ""
      : question;
  const head = [
    "<thread_advisor>",
    ...(title === "" ? [] : [`Thread: ${title}`]),
    ...(goal === "" ? [] : [`Goal:\n${goal}`]),
  ];
  const tail = [
    ...(request === "" ? [] : [`Question:\n${request}`]),
    ...(focus === undefined || focus.length === 0 ? [] : [`Focus:\n${focus}`]),
    "</thread_advisor>",
  ];
  const budget = ADVISOR_DIGEST_MAX_CHARS - head.join("\n").length - tail.join("\n").length - 32;
  const items = input.items.map(renderItem);
  let used = items.reduce((total, item) => total + item.length + 1, 0);
  let first = 0;
  while (first < items.length && used > budget) {
    used -= (items[first] ?? "").length + 1;
    first += 1;
  }
  const kept = first === 0 ? items : items.slice(first);
  const transcript = kept.length === 0 ? [] : ["Transcript (oldest to newest):", ...kept];
  return [ADVISOR_INSTRUCTIONS, "", ...head, ...transcript, ...tail].join("\n");
}
