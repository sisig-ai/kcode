import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import {
  DEFAULT_SUITE_ATTENTION,
  DEFAULT_SUITE_AUTONOMY,
  EnvironmentId,
  SuiteId,
  ThreadId,
  type KanbanCard,
  type KanbanCardSummary,
} from "@kcode/contracts";
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { appAtomRegistry } from "../../../rpc/atomRegistry";

const environmentId = EnvironmentId.make("environment-suites");
const suiteId = SuiteId.make("suite-beta");
const ISO = "2026-12-09T00:00:00.000Z";

const state = vi.hoisted(() => ({
  suite: null as unknown,
  allowedAtom: null as unknown,
  liveScope: true,
  cards: [] as ReadonlyArray<KanbanCardSummary>,
  fullCard: null as unknown,
  navigate: vi.fn(),
  kanbanList: vi.fn(),
  kanbanReadCard: vi.fn(),
  kanbanCreateCard: vi.fn(),
  kanbanUpdateCard: vi.fn(),
  kanbanAddComment: vi.fn(),
  kanbanSetArtifactLink: vi.fn(),
  startTurn: vi.fn(),
}));

vi.mock(import("../../../state/session"), async (original) => {
  const actual = await original();
  return { ...actual, readEnvironmentScope: (() => state.liveScope) as never };
});

vi.mock(import("../../../state/suites"), async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true).pipe(Atom.keepAlive);
  state.allowedAtom = allowed;
  const command = () => ({ permissionAtom: () => allowed });
  return {
    useSuite: (() => state.suite) as never,
    useSuiteSnapshotReceived: (() => true) as never,
    useSuiteEnvironmentUnreachable: (() => false) as never,
    suiteCommands: {
      kanbanList: command(),
      kanbanReadCard: command(),
      kanbanCreateCard: command(),
      kanbanUpdateCard: command(),
      kanbanAddComment: command(),
      kanbanSetArtifactLink: command(),
    } as never,
  };
});

vi.mock(import("../../../state/use-atom-command"), async () => {
  const { suiteCommands } = await import("../../../state/suites");
  const { threadEnvironment } = await import("../../../state/threads");
  const byCommand = new Map<unknown, unknown>([
    [suiteCommands.kanbanList, state.kanbanList],
    [suiteCommands.kanbanReadCard, state.kanbanReadCard],
    [suiteCommands.kanbanCreateCard, state.kanbanCreateCard],
    [suiteCommands.kanbanUpdateCard, state.kanbanUpdateCard],
    [suiteCommands.kanbanAddComment, state.kanbanAddComment],
    [suiteCommands.kanbanSetArtifactLink, state.kanbanSetArtifactLink],
    [threadEnvironment.startTurn, state.startTurn],
  ]);
  return { useAtomCommand: ((command: unknown) => byCommand.get(command)) as never };
});

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original();
  return { ...actual, useNavigate: () => state.navigate };
});

vi.mock(import("../SuiteHeader"), () => ({
  SuiteHeader: (({ suite }: { readonly suite: { readonly title: string } }) => (
    <header>
      <span>{suite.title}</span>
    </header>
  )) as never,
}));

vi.mock(import("../../ChatMarkdown"), () => ({
  default: (({ text }: { readonly text: string }) => <div>{text}</div>) as never,
}));

import { toastManager } from "../../ui/toast";
import { SuiteKanbanView } from "./SuiteKanbanView";

function summary(
  id: string,
  status: KanbanCardSummary["status"],
  position: number,
  title: string,
  extra: Partial<KanbanCardSummary> = {},
): KanbanCardSummary {
  return {
    id,
    suiteId,
    cardKey: `PK-${id.slice(-3)}`,
    seq: position + 1,
    title,
    status,
    position,
    archivedAt: null,
    commentCount: 0,
    artifactCount: 0,
    createdAt: ISO,
    updatedAt: ISO,
    ...extra,
  };
}

const CARDS: ReadonlyArray<KanbanCardSummary> = [
  summary("card-001", "todo", 0, "Ship the beta", { commentCount: 2, artifactCount: 1 }),
  summary("card-002", "todo", 1, "Write the notes"),
  summary("card-003", "in_progress", 0, "Build the board"),
  summary("card-004", "blocked", 0, "Wait on design"),
  summary("card-005", "done", 0, "Kickoff done"),
];

function fullCard(): KanbanCard {
  return {
    ...CARDS[0]!,
    description: "Ship the beta plan.",
    artifacts: ["plan.md"],
    comments: [
      {
        id: "comment-1",
        cardId: "card-001",
        body: "Looks good.",
        authorRole: "user",
        authorThreadId: null,
        createdAt: ISO,
      },
      {
        id: "comment-2",
        cardId: "card-001",
        body: "Suite note.",
        authorRole: "coordinator",
        authorThreadId: ThreadId.make("suite-coordinator"),
        createdAt: ISO,
      },
    ],
    commentOffset: 0,
  };
}

type KanbanCounts = NonNullable<ScopedSuite["kanban"]>["counts"];

function makeSuite(
  counts: KanbanCounts = { todo: 2, in_progress: 1, blocked: 1, done: 1 },
): ScopedSuite {
  return {
    id: suiteId,
    title: "Ship the beta",
    slug: "ship-the-beta",
    goal: "Ship the Suites beta",
    instructions: "",
    color: "blue",
    icon: null,
    coordinatorThreadId: ThreadId.make("suite-coordinator"),
    createdAt: ISO,
    archivedAt: null,
    members: [],
    artifacts: [
      { name: "plan.md", revision: 4, updatedAt: ISO, updatedByThreadId: null, size: 18 },
      { name: "notes.md", revision: 1, updatedAt: ISO, updatedByThreadId: null, size: 6 },
    ],
    memoryCount: 1,
    memoryStamp: "1",
    commitments: [],
    autonomy: DEFAULT_SUITE_AUTONOMY,
    authority: "conservative",
    attention: DEFAULT_SUITE_ATTENTION,
    activity: [],
    needsYou: [],
    environmentId,
    kanban: {
      prefix: "PK",
      stamp: "stamp-1",
      counts,
    },
  };
}

function reset(
  options: {
    readonly canWrite?: boolean;
    readonly liveScope?: boolean;
    readonly counts?: KanbanCounts;
    readonly cards?: ReadonlyArray<KanbanCardSummary>;
    readonly fullCard?: KanbanCard;
  } = {},
) {
  vi.clearAllMocks();
  appAtomRegistry.set(state.allowedAtom as never, options.canWrite ?? true);
  state.liveScope = options.liveScope ?? true;
  state.suite = makeSuite(options.counts);
  state.cards = options.cards ?? CARDS;
  state.fullCard = options.fullCard ?? fullCard();
  state.startTurn.mockResolvedValue(AsyncResult.success(undefined));
  state.kanbanList.mockImplementation(async ({ input }: { input: Record<string, unknown> }) => {
    const cards =
      input.artifact === undefined
        ? state.cards.filter((card) => input.includeArchived === true || card.archivedAt === null)
        : state.cards.filter((card) => card.id === "card-001");
    return AsyncResult.success({ cards, total: cards.length });
  });
  state.kanbanReadCard.mockImplementation(async () =>
    AsyncResult.success(structuredClone(state.fullCard)),
  );
  state.kanbanCreateCard.mockResolvedValue(
    AsyncResult.success({
      ...summary("card-006", "todo", 2, "New thing"),
      description: "",
      artifacts: [],
      comments: [],
      commentOffset: 0,
    }),
  );
  state.kanbanUpdateCard.mockResolvedValue(AsyncResult.success(structuredClone(state.fullCard)));
  state.kanbanAddComment.mockImplementation(async ({ input }: { input: { body: string } }) => {
    const current = state.fullCard as KanbanCard;
    const comment = {
      id: "comment-3",
      cardId: current.id,
      body: input.body,
      authorRole: "user" as const,
      authorThreadId: null,
      createdAt: ISO,
    };
    state.fullCard = {
      ...current,
      comments: [...current.comments, comment],
      commentCount: current.commentCount + 1,
    };
    return AsyncResult.success(comment);
  });
  state.kanbanSetArtifactLink.mockImplementation(
    async ({ input }: { input: { artifact: string; linked: boolean } }) => {
      const current = state.fullCard as KanbanCard;
      state.fullCard = {
        ...current,
        artifacts: input.linked
          ? [...current.artifacts, input.artifact]
          : current.artifacts.filter((name) => name !== input.artifact),
      };
      return AsyncResult.success(structuredClone(state.fullCard));
    },
  );
}

function boardTree(cardRef: string | null) {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <SuiteKanbanView environmentId={environmentId} suiteId={suiteId} cardRef={cardRef} />
    </RegistryContext.Provider>
  );
}

async function mount(
  options: {
    readonly canWrite?: boolean;
    readonly liveScope?: boolean;
    readonly cardRef?: string | null;
    readonly counts?: KanbanCounts;
    readonly cards?: ReadonlyArray<KanbanCardSummary>;
    readonly fullCard?: KanbanCard;
  } = {},
) {
  reset(options);
  return render(boardTree(options.cardRef ?? null), {
    router: `/suites/${environmentId}/${suiteId}/kanban`,
  });
}

function lane(screen: Awaited<ReturnType<typeof mount>>, status: string) {
  return screen.container.querySelector<HTMLElement>(`[data-kanban-lane="${status}"]`)!;
}

function laneHeader(screen: Awaited<ReturnType<typeof mount>>, status: string) {
  return lane(screen, status).parentElement!.querySelector("header")!.textContent!;
}

function grip(screen: Awaited<ReturnType<typeof mount>>, cardKey: string) {
  return screen.container.querySelector<HTMLButtonElement>(
    `button[aria-label="Drag card ${cardKey}"]`,
  )!;
}

function tile(screen: Awaited<ReturnType<typeof mount>>, cardId: string) {
  return screen.container.querySelector<HTMLElement>(`[data-card-id="${cardId}"]`);
}

function nudgeButtonIn(root: ParentNode | null) {
  if (root === null) return null;
  return (
    [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      /nudge/i.test(`${button.getAttribute("aria-label") ?? ""} ${button.textContent ?? ""}`),
    ) ?? null
  );
}

function sheetNudgeButton() {
  return nudgeButtonIn(document.querySelector<HTMLElement>('[data-slot="sheet-popup"]'));
}

function expectNudgeTurn(text: string) {
  expect(state.startTurn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      environmentId,
      input: expect.objectContaining({
        threadId: ThreadId.make("suite-coordinator"),
        message: expect.objectContaining({
          messageId: expect.stringMatching(/^message:suite-nudge:/),
          role: "user",
          text,
        }),
        dispatchMode: "auto",
      }),
    }),
  );
}

const ARCHIVED_CARD = summary("card-006", "todo", 2, "Archived idea", { archivedAt: ISO });

it("renders four lanes with counts and tiles", async () => {
  await using screen = await mount();

  await expect.element(screen.getByText("PK-001")).toBeVisible();
  expect(lane(screen, "todo").textContent).toContain("Ship the beta");
  expect(lane(screen, "todo").textContent).toContain("2");
  expect(lane(screen, "in_progress").textContent).toContain("Build the board");
  expect(lane(screen, "blocked").textContent).toContain("Wait on design");
  expect(lane(screen, "done").textContent).toContain("Kickoff done");
  expect(screen.container.textContent).toContain("To-do");
  expect(screen.container.textContent).toContain("In Progress");
  expect(grip(screen, "PK-001").disabled).toBe(false);
});

it("shows server lane counts until search or archived narrows the board", async () => {
  await using screen = await mount({
    counts: { todo: 7, in_progress: 3, blocked: 1, done: 1 },
  });

  await expect.element(screen.getByText("PK-001")).toBeVisible();
  expect(laneHeader(screen, "todo")).toContain("7");

  await userEvent.click(screen.getByRole("button", { name: "Show archived" }));
  await vi.waitFor(() => expect(laneHeader(screen, "todo")).toContain("2"));
  expect(grip(screen, "PK-001").disabled).toBe(true);

  await userEvent.fill(screen.getByRole("textbox", { name: "Search cards" }), "Ship");
  await vi.waitFor(() => expect(laneHeader(screen, "todo")).toContain("1"));
});

it("shows loading instead of the previous card when the open card changes", async () => {
  await using screen = await mount({ cardRef: "PK-001" });

  await expect.element(screen.getByText("Ship the beta plan.")).toBeVisible();

  let resolveSecond: (value: unknown) => void = () => {};
  state.kanbanReadCard.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveSecond = resolve;
      }),
  );
  const secondCard: KanbanCard = {
    ...CARDS[1]!,
    description: "Second card plan.",
    artifacts: [],
    comments: [],
    commentOffset: 0,
  };

  await screen.rerender(boardTree("PK-002"));
  await expect.element(screen.getByText("Loading", { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Ship the beta plan.");

  resolveSecond(AsyncResult.success(secondCard));
  await expect.element(screen.getByText("Second card plan.")).toBeVisible();
});

it("creates a card and opens it", async () => {
  await using screen = await mount();

  await expect.element(screen.getByRole("button", { name: "New card" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "New card" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "Title" }), "New thing");
  // The dialog backdrop intercepts real clicks in this harness; click the button directly.
  (screen.getByRole("button", { name: "Create card" }).element() as HTMLButtonElement).click();

  expect(state.kanbanCreateCard).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, title: "New thing", description: "" },
  });
  await vi.waitFor(() =>
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ search: { card: "PK-006" } }),
    ),
  );
});

it("moves a card with the tile status menu", async () => {
  await using screen = await mount();

  await expect.element(screen.getByText("PK-001")).toBeVisible();
  const tile = screen.container.querySelector<HTMLElement>('[data-card-id="card-001"]')!;
  await userEvent.click(tile.querySelector<HTMLButtonElement>('button[aria-label="Move card"]')!);
  await userEvent.click(page.getByRole("menuitem", { name: "In Progress" }));

  expect(state.kanbanUpdateCard).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, card: "card-001", status: "in_progress", position: 1 },
  });
});

it("opens a card with its description, artifacts, comments, and posts a comment", async () => {
  await using screen = await mount({ cardRef: "PK-001" });

  await expect.element(screen.getByText("Ship the beta plan.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "plan.md", exact: true })).toBeVisible();
  await expect.element(screen.getByText("Looks good.")).toBeVisible();
  await expect.element(screen.getByText("Suite note.")).toBeVisible();
  await expect.element(screen.getByText("You", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Suite", { exact: true })).toBeVisible();

  await userEvent.fill(screen.getByRole("textbox", { name: "Add a comment" }), "Posting works");
  // The sheet backdrop intercepts real clicks in this harness; click the button directly.
  (screen.getByRole("button", { name: "Comment" }).element() as HTMLButtonElement).click();

  expect(state.kanbanAddComment).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, card: "card-001", body: "Posting works" },
  });
  await expect.element(screen.getByText("Posting works")).toBeVisible();
});

it("links and unlinks an artifact from the sheet", async () => {
  await using screen = await mount({ cardRef: "PK-001" });

  await expect.element(screen.getByText("Ship the beta plan.")).toBeVisible();
  // The sheet backdrop intercepts real clicks in this harness; click the button directly.
  (screen.getByRole("button", { name: "Link artifact" }).element() as HTMLButtonElement).click();
  await userEvent.click(page.getByRole("menuitem", { name: "notes.md" }));
  expect(state.kanbanSetArtifactLink).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, card: "card-001", artifact: "notes.md", linked: true },
  });

  (screen.getByRole("button", { name: "Unlink plan.md" }).element() as HTMLButtonElement).click();
  expect(state.kanbanSetArtifactLink).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, card: "card-001", artifact: "plan.md", linked: false },
  });
});

it("disables board write controls without permission", async () => {
  await using screen = await mount({ canWrite: false });

  await expect.element(screen.getByRole("button", { name: "New card" })).toBeDisabled();
  const tile = screen.container.querySelector<HTMLElement>('[data-card-id="card-001"]')!;
  expect(tile.querySelector<HTMLButtonElement>('button[aria-label="Move card"]')?.disabled).toBe(
    true,
  );
  expect(grip(screen, "PK-001").disabled).toBe(true);
  await expect.element(screen.getByRole("button", { name: "Nudge PK-001" })).toBeDisabled();
});

it("disables sheet write controls without permission", async () => {
  await using screen = await mount({ canWrite: false, cardRef: "PK-001" });

  await expect.element(screen.getByText("Ship the beta plan.")).toBeVisible();
  await expect.element(screen.getByRole("combobox", { name: "Card status" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Archive" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Nudge", exact: true })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Comment" })).toBeDisabled();
});

it("offers nudge on active cards in todo, in progress, and blocked lanes only", async () => {
  await using screen = await mount({ cards: [...CARDS, ARCHIVED_CARD] });

  await expect.element(screen.getByText("PK-001")).toBeVisible();
  for (const cardId of ["card-001", "card-002", "card-003", "card-004"]) {
    expect(nudgeButtonIn(tile(screen, cardId)), cardId).not.toBeNull();
  }
  expect(nudgeButtonIn(tile(screen, "card-005"))).toBeNull();
  expect(tile(screen, "card-006")).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Show archived" }));
  await expect.element(screen.getByText("PK-006")).toBeVisible();
  expect(nudgeButtonIn(tile(screen, "card-006"))).toBeNull();
});

it("offers nudge in the sheet only while the card is active", async () => {
  for (const status of ["todo", "in_progress", "blocked"] as const) {
    await using screen = await mount({
      cardRef: "PK-001",
      fullCard: { ...fullCard(), status },
    });

    await expect.element(screen.getByText("Ship the beta plan.")).toBeVisible();
    expect(sheetNudgeButton(), status).not.toBeNull();
  }

  for (const card of [
    { ...fullCard(), status: "done" as const },
    { ...fullCard(), archivedAt: ISO },
  ]) {
    await using screen = await mount({ cardRef: "PK-001", fullCard: card });

    await expect.element(screen.getByText("Ship the beta plan.")).toBeVisible();
    expect(sheetNudgeButton()).toBeNull();
  }
});

it("nudges the Suite coordinator from a tile without opening or dragging the card", async () => {
  await using screen = await mount();

  await expect.element(screen.getByText("PK-001")).toBeVisible();
  using toast = vi.spyOn(toastManager, "add");
  const button = screen
    .getByRole("button", { name: "Nudge PK-001" })
    .element() as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  expect(button.parentElement?.closest("button")).toBeNull();
  expect(button).not.toBe(grip(screen, "PK-001"));

  await userEvent.click(button);

  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.kanbanUpdateCard).not.toHaveBeenCalled();
  expectNudgeTurn(
    'Nudge on PK-001 ("Ship the beta", status: todo): please check on this card and keep the work going.',
  );
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" })),
  );
});

it("nudges from the sheet with the card's current status", async () => {
  await using screen = await mount({
    cardRef: "PK-001",
    fullCard: { ...fullCard(), status: "blocked" },
  });

  await expect.element(screen.getByText("Ship the beta plan.")).toBeVisible();
  using toast = vi.spyOn(toastManager, "add");
  const button = sheetNudgeButton();
  expect(button).not.toBeNull();
  button!.click();

  expectNudgeTurn(
    'Nudge on PK-001 ("Ship the beta", status: blocked): please check on this card and keep the work going.',
  );
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" })),
  );
});

it("shares a pending nudge across the tile and sheet and sends only once", async () => {
  await using screen = await mount({ cardRef: "PK-001" });

  await expect.element(screen.getByText("Ship the beta plan.")).toBeVisible();
  using toast = vi.spyOn(toastManager, "add");
  const pendingTurn = Promise.withResolvers<AsyncResult.AsyncResult<void, unknown>>();
  state.startTurn.mockImplementationOnce(() => pendingTurn.promise);
  const tileButton = nudgeButtonIn(tile(screen, "card-001"));
  const sheetButton = sheetNudgeButton();
  expect(tileButton).not.toBeNull();
  expect(sheetButton).not.toBeNull();
  expect(sheetButton).not.toBe(tileButton);

  sheetButton!.click();
  await vi.waitFor(() => expect(sheetButton!.disabled).toBe(true));
  expect(tileButton!.disabled).toBe(true);
  tileButton!.click();
  sheetButton!.click();
  expect(state.startTurn).toHaveBeenCalledTimes(1);

  pendingTurn.resolve(AsyncResult.success(undefined));
  await vi.waitFor(() => expect(sheetButton!.disabled).toBe(false));
  expect(tileButton!.disabled).toBe(false);
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" })),
  );
});

it("re-enables nudge after the live scope denies dispatch", async () => {
  await using screen = await mount({ liveScope: false });

  await expect.element(screen.getByText("PK-001")).toBeVisible();
  using toast = vi.spyOn(toastManager, "add");
  const button = screen
    .getByRole("button", { name: "Nudge PK-001" })
    .element() as HTMLButtonElement;
  expect(button.disabled).toBe(false);

  await userEvent.click(button);

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description: "This connection cannot change threads or projects.",
      }),
    ),
  );
  expect(state.startTurn).not.toHaveBeenCalled();
  expect(button.disabled).toBe(false);
});

it("shows an error toast and retries after failed send", async () => {
  await using screen = await mount();

  await expect.element(screen.getByText("PK-001")).toBeVisible();
  using toast = vi.spyOn(toastManager, "add");
  state.startTurn.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("Coordinator offline"))),
  );
  const button = nudgeButtonIn(tile(screen, "card-001"));
  expect(button).not.toBeNull();

  await userEvent.click(button!);

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", description: "Coordinator offline" }),
    ),
  );
  expect(button!.disabled).toBe(false);

  await userEvent.click(button!);

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" })),
  );
  expect(state.startTurn).toHaveBeenCalledTimes(2);
});

it("clears pending and recovers when the dispatch promise rejects", async () => {
  await using screen = await mount();

  await expect.element(screen.getByText("PK-001")).toBeVisible();
  using toast = vi.spyOn(toastManager, "add");
  state.startTurn.mockRejectedValueOnce(new Error("Connection dropped"));
  const button = nudgeButtonIn(tile(screen, "card-001"));
  expect(button).not.toBeNull();

  await userEvent.click(button!);

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", description: "Connection dropped" }),
    ),
  );
  await vi.waitFor(() => expect(button!.disabled).toBe(false));

  await userEvent.click(button!);

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" })),
  );
  expect(state.startTurn).toHaveBeenCalledTimes(2);
});

it("marks a lost transport reply as unconfirmed without retrying", async () => {
  await using screen = await mount();

  await expect.element(screen.getByText("PK-001")).toBeVisible();
  using toast = vi.spyOn(toastManager, "add");
  state.startTurn.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(
        new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: "socket closed",
            cause: new Error("socket closed"),
          }),
        }),
      ),
    ),
  );
  const button = screen
    .getByRole("button", { name: "Nudge PK-001" })
    .element() as HTMLButtonElement;

  await userEvent.click(button);

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "Delivery unconfirmed. Check Suite chat before nudging again.",
      }),
    ),
  );
  expect(state.startTurn).toHaveBeenCalledTimes(1);
  expect(button.disabled).toBe(false);
});
