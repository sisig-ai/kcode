import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@kcode/contracts";
import type { Thread } from "../types";
import { makeThreadFixture } from "../test-fixtures";
import {
  buildProjectActionItems,
  buildProjectKnowledgeActionItem,
  buildProjectWikiActionItem,
  buildProjectKnowledgeSearchItems,
  buildRootGroups,
  buildThreadActionItems,
  canFindOnActivePreviewPage,
  canUseBrowserFolderPicker,
  filterCommandPaletteGroups,
  reduceCommandPaletteUiState,
  resolveAddProjectEntry,
  createCommandPaletteSearchState,
  reduceCommandPaletteSearchState,
  type CommandPaletteUiState,
} from "./CommandPalette.logic";

describe("reduceCommandPaletteUiState", () => {
  it("starts a new session when a shortcut replaces the active mode", () => {
    let state: CommandPaletteUiState = {
      open: false,
      mode: "command",
      openIntent: null,
      session: 0,
    };
    state = reduceCommandPaletteUiState(state, { _tag: "OpenNewThreadIn" });
    expect(state).toMatchObject({ open: true, openIntent: { kind: "new-thread-in" }, session: 1 });
    state = reduceCommandPaletteUiState(state, { _tag: "ToggleMode", mode: "files" });
    expect(state).toMatchObject({ mode: "files", openIntent: null, session: 2 });
    state = reduceCommandPaletteUiState(state, { _tag: "OpenAddProject" });
    expect(state).toMatchObject({
      mode: "command",
      openIntent: { kind: "add-project" },
      session: 3,
    });
  });
});

describe("resolveAddProjectEntry", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");

  it("asks for an environment when there is a choice or no connected default", () => {
    expect(
      resolveAddProjectEntry([{ environmentId: local }, { environmentId: remote }], local),
    ).toEqual({ kind: "choose-environment" });
    expect(resolveAddProjectEntry([{ environmentId: local }], null)).toEqual({
      kind: "choose-environment",
    });
  });
});

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("buildThreadActionItems", () => {
  it("orders groups by their best match, so a strong thread is not under a weak action", () => {
    const action = (value: string, title: string) => ({
      kind: "action" as const,
      value,
      searchTerms: [title],
      title,
      icon: null,
      run: async () => undefined,
    });
    const threadSearchItems = buildThreadActionItems({
      threads: [makeThread({ title: "Upgrade to pnpm 12" })],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const labels = (query: string) =>
      filterCommandPaletteGroups({
        activeGroups: [
          { value: "actions", label: "Actions", items: [action("action:upload", "Upload file")] },
        ],
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems,
      }).map((group) => group.label);

    expect(labels("upgrade")).toEqual(["Threads"]);
    expect(labels("upl")).toEqual(["Actions"]);
    // A short query still finds a command by a keyword it equals.
    const prGroups = filterCommandPaletteGroups({
      activeGroups: [
        {
          value: "actions",
          label: "Actions",
          items: [
            {
              kind: "action",
              value: "action:open-prs",
              searchTerms: ["Open pull requests", "pr", "prs", "review"],
              title: "Open pull requests",
              icon: null,
              run: async () => undefined,
            },
            action("action:project", "Project settings"),
          ],
        },
      ],
      query: "pr",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });
    expect(prGroups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
      "action:open-prs",
      "action:project",
    ]);
    expect(labels("up")).toEqual(["Actions", "Threads"]);
    expect(labels("pnpm up")).toEqual(["Threads"]);
  });

  it("reuses a thread's search subject across builds", () => {
    const threads = [makeThread({ title: "Upgrade to pnpm 12" })];
    const build = () =>
      buildThreadActionItems({
        threads,
        projectByKey: new Map(),
        icon: null,
        runThread: async () => undefined,
      })[0]?.threadSearch;

    expect(build()).toBe(build());
  });

  it("hides subagent threads and delegated tasks but keeps forks", () => {
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: parentId, title: "Parent" }),
        makeThread({
          id: delegatedId,
          title: "Delegated task",
          delegatedFrom: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThread({
          id: ThreadId.make("subagent"),
          title: "Subagent",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThread({
          id: ThreadId.make("fork"),
          title: "Fork",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value).toSorted()).toEqual([
      "thread:environment-local:fork",
      "thread:environment-local:parent",
    ]);
  });

  it("ranks word-start title matches above newer mid-word matches", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("mid-word"),
          title: "Fix oauth redirect",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("word-start"),
          title: "Clean up auth tokens",
          updatedAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("branch-word-start"),
          title: "Refactor login",
          branch: "feature/auth-cleanup",
          updatedAt: "2026-03-01T00:00:00.000Z",
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "auth",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:environment-local:word-start",
      "thread:environment-local:branch-word-start",
      "thread:environment-local:mid-word",
    ]);
  });

  it("excludes orphan remote delegates and departed handoff copies even outside delegatedUnderParent", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: ThreadId.make("listed"), title: "Deploy fix" }),
        makeThread({
          id: ThreadId.make("orphan-delegate"),
          title: "Deploy fix",
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-remote"),
            threadId: ThreadId.make("archived-parent"),
            title: "Deploy fix",
          },
        }),
        makeThread({
          id: ThreadId.make("departed-copy"),
          title: "Deploy fix",
          handoff: {
            handoffId: "h-1",
            state: "departed",
            environmentId: EnvironmentId.make("env-remote"),
            label: "Remote",
            threadId: ThreadId.make("continued"),
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value)).toEqual(["thread:environment-local:listed"]);
  });

  it("offers project knowledge for an eligible project and omits it for an ineligible one", () => {
    const project = {
      id: PROJECT_ID,
      environmentId: LOCAL_ENVIRONMENT_ID,
      title: "Web App",
      displayName: "Web App",
      workspaceRoot: "/Users/theo/code/web-app",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    };
    const run = vi.fn(async () => undefined);
    const action = buildProjectKnowledgeActionItem({
      project,
      eligible: true,
      icon: null,
      run,
    });
    expect(action?.value).toBe("action:project-knowledge");
    expect(action?.title).toBe("Open project knowledge");
    expect(
      buildProjectKnowledgeActionItem({ project, eligible: false, icon: null, run }),
    ).toBeNull();
    expect(
      buildProjectKnowledgeActionItem({ project: null, eligible: true, icon: null, run }),
    ).toBeNull();

    const searchItems = buildProjectKnowledgeSearchItems({
      projects: [project, { ...project, id: ProjectId.make("project-2"), displayName: "Scratch" }],
      eligible: (candidate) => candidate.id === PROJECT_ID,
      icon: () => null,
      runProjectKnowledge: async () => undefined,
    });
    expect(searchItems.map((item) => [item.value, item.title])).toEqual([
      ["project-knowledge:environment-local:project-1", "Project knowledge: Web App"],
    ]);
  });

  it("offers the project wiki for an eligible project and omits it otherwise", () => {
    const project = {
      id: PROJECT_ID,
      environmentId: LOCAL_ENVIRONMENT_ID,
      title: "Web App",
      displayName: "Web App",
      workspaceRoot: "/Users/theo/code/web-app",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    };
    const run = vi.fn(async () => undefined);
    const action = buildProjectWikiActionItem({
      project,
      eligible: true,
      icon: null,
      run,
    });
    expect(action?.value).toBe("action:open-project-wiki");
    expect(action?.title).toBe("Open project wiki");
    expect(buildProjectWikiActionItem({ project, eligible: false, icon: null, run })).toBeNull();
    expect(
      buildProjectWikiActionItem({ project: null, eligible: true, icon: null, run }),
    ).toBeNull();
  });

  it("strips home-directory prefixes from project search terms while preserving description", () => {
    const project = {
      id: PROJECT_ID,
      environmentId: LOCAL_ENVIRONMENT_ID,
      title: "Web App",
      displayName: "Web App",
      workspaceRoot: "/Users/theo/code/web-app",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    };
    const [item] = buildProjectActionItems({
      projects: [project],
      valuePrefix: "project",
      icon: () => null,
      runProject: async () => undefined,
    });

    expect(item?.description).toBe("/Users/theo/code/web-app");
    expect(item?.searchTerms).toContain("code/web-app");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("theo");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("users");
  });

  it("does not match scratch threads on the 'No project' placeholder title", () => {
    const scratchProjectId = ProjectId.make("scratch");
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("scratch-1"),
          projectId: scratchProjectId,
          title: "Quick investigation",
        }),
      ],
      projectByKey: new Map([
        [`${LOCAL_ENVIRONMENT_ID}:${scratchProjectId}`, { title: "No project", isScratch: true }],
      ]),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups).toEqual([]);
  });
});

it.each(["#10839", "https://github.com/kcode/kcode/pull/10839"])(
  "finds linked threads from PR query %s",
  (query) => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          title: "Implementation",
          pullRequests: [
            {
              host: "github.com",
              repository: "kcode/kcode",
              number: 10839,
              url: "https://github.com/kcode/kcode/pull/10839",
              source: "manual",
              linkedAt: "2026-09-08T00:00:00Z",
              snapshot: null,
              stack: null,
            },
          ],
        }),
        makeThread({ id: ThreadId.make("unrelated"), title: "Other work" }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });
    expect(groups.flatMap((group) => group.items.map((item) => item.title))).toEqual([
      "Implementation",
    ]);
  },
);

describe("command palette search return", () => {
  const picker = { addonIcon: null, groups: [] };

  it("restores each parent query when backing out of nested pickers", () => {
    let state = createCommandPaletteSearchState(">new thread");
    state = reduceCommandPaletteSearchState(state, { type: "push", view: picker });
    expect(state.query).toBe("");
    state = reduceCommandPaletteSearchState(state, { type: "query", query: "remote project" });
    state = reduceCommandPaletteSearchState(state, {
      type: "push",
      view: { ...picker, initialQuery: "~/" },
    });
    expect(state.query).toBe("~/");

    state = reduceCommandPaletteSearchState(state, { type: "query", query: "" });
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe("remote project");
    expect(state.views).toHaveLength(1);
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe(">new thread");
    expect(state.views).toHaveLength(0);
  });
});

describe("suite and wiki search groups", () => {
  const item = (value: string, title: string, searchTerms: ReadonlyArray<string> = [title]) => ({
    kind: "action" as const,
    value,
    searchTerms,
    title,
    icon: null,
    run: async () => undefined,
  });
  const threadItem = item("thread:environment-local:thread-1", "Apollo thread");
  const suiteItem = item("suite:environment-local:suite-1", "Apollo program");
  const wikiItem = item("wiki:environment-local:suite-1:onboarding", "Apollo onboarding", [
    "Apollo onboarding",
    "How Apollo onboarding works",
    "Guides",
    "Apollo program",
  ]);
  const projectItem = item("project:environment-local:project-1", "Apollo project");
  const rootGroups = [
    { value: "actions", label: "Actions", items: [item("action:settings", "Open settings")] },
    { value: "suites", label: "Suites", items: [suiteItem] },
  ];

  const search = (
    query: string,
    overrides: Partial<Parameters<typeof filterCommandPaletteGroups>[0]> = {},
  ) =>
    filterCommandPaletteGroups({
      activeGroups: rootGroups,
      query,
      isInSubmenu: false,
      projectSearchItems: [projectItem],
      suiteSearchItems: [suiteItem],
      wikiSearchItems: [wikiItem],
      threadSearchItems: [threadItem],
      ...overrides,
    });

  it("orders threads, suites, wiki, then projects for a shared title word", () => {
    const groups = search("Apollo");
    expect(groups.map((group) => group.value)).toEqual([
      "threads-search",
      "suites-search",
      "wiki-search",
      "projects-search",
    ]);
    expect(groups.find((group) => group.value === "suites-search")?.label).toBe("Suites");
    expect(groups.find((group) => group.value === "wiki-search")?.label).toBe("Wiki pages");
  });

  it("finds a Suite by its title and a wiki page by its summary", () => {
    expect(search("program")[0]?.value).toBe("suites-search");
    const wikiGroups = search("works");
    expect(wikiGroups.map((group) => group.value)).toEqual(["wiki-search"]);
    expect(wikiGroups[0]?.items.map((entry) => entry.value)).toEqual([
      "wiki:environment-local:suite-1:onboarding",
    ]);
  });

  it("keeps Suites and wiki pages out of the actions filter and submenus", () => {
    expect(search(">Apollo").map((group) => group.value)).not.toContain("suites-search");
    expect(search(">Apollo").map((group) => group.value)).not.toContain("wiki-search");
    const submenu = search("Apollo", { isInSubmenu: true });
    expect(submenu.map((group) => group.value)).not.toContain("suites-search");
    expect(submenu.map((group) => group.value)).not.toContain("wiki-search");
  });

  it("lists recent Suites after recent threads in the root groups", () => {
    const groups = buildRootGroups({
      actionItems: [item("action:new", "New thread")],
      recentThreadItems: [threadItem],
      suiteItems: [suiteItem],
    });
    expect(groups.map((group) => group.value)).toEqual(["actions", "recent-threads", "suites"]);
    expect(groups.at(-1)?.label).toBe("Suites");
  });
});

describe("canUseBrowserFolderPicker", () => {
  const base = {
    isBrowsing: true,
    browseEnvironmentId: EnvironmentId.make("environment-local"),
    hasDesktopBridge: false,
    canReadFiles: true,
    canCreateProject: true,
    environmentCanCreateProject: true,
    relativePathNeedsActiveProject: false,
    isCloneDestinationStep: false,
    canWriteSourceControl: true,
    canCreateClonedProject: true,
  };

  it("allows adding a project and cloning into a picked folder", () => {
    expect(canUseBrowserFolderPicker(base)).toBe(true);
    expect(canUseBrowserFolderPicker({ ...base, isCloneDestinationStep: true })).toBe(true);
  });

  it("hides the picker without the scopes or path its action needs", () => {
    expect(canUseBrowserFolderPicker({ ...base, canCreateProject: false })).toBe(false);
    expect(
      canUseBrowserFolderPicker({
        ...base,
        isCloneDestinationStep: true,
        canWriteSourceControl: false,
      }),
    ).toBe(false);
    expect(
      canUseBrowserFolderPicker({
        ...base,
        isCloneDestinationStep: true,
        canCreateClonedProject: false,
      }),
    ).toBe(false);
    expect(canUseBrowserFolderPicker({ ...base, relativePathNeedsActiveProject: true })).toBe(
      false,
    );
  });
});

describe("canFindOnActivePreviewPage", () => {
  const loadedServerTab = {
    runtime: "server",
    navStatus: { _tag: "Success", url: "https://example.com", title: "Example" },
  } as const;
  const base = {
    previewOpen: true,
    desktopPreviewBridge: false,
    snapshot: loadedServerTab,
    serverBrowser: true,
    previewFindInPage: true,
    pdf: false,
  };

  it("allows a loaded server-rendered tab when the server advertises find in page", () => {
    expect(canFindOnActivePreviewPage(base)).toBe(true);
  });

  it("hides the action when the preview is closed, not server-rendered, or unsupported", () => {
    expect(canFindOnActivePreviewPage({ ...base, previewOpen: false })).toBe(false);
    expect(canFindOnActivePreviewPage({ ...base, previewFindInPage: false })).toBe(false);
    expect(canFindOnActivePreviewPage({ ...base, serverBrowser: false })).toBe(false);
    expect(canFindOnActivePreviewPage({ ...base, snapshot: null })).toBe(false);
    expect(canFindOnActivePreviewPage({ ...base, pdf: true })).toBe(false);
    expect(
      canFindOnActivePreviewPage({
        ...base,
        snapshot: { ...loadedServerTab, runtime: "desktop" },
      }),
    ).toBe(false);
    expect(
      canFindOnActivePreviewPage({
        ...base,
        snapshot: { runtime: "server", navStatus: { _tag: "Idle" } },
      }),
    ).toBe(false);
    expect(
      canFindOnActivePreviewPage({
        ...base,
        snapshot: {
          runtime: "server",
          navStatus: {
            _tag: "LoadFailed",
            url: "https://example.com",
            title: "Example",
            code: 500,
            description: "Failed",
          },
        },
      }),
    ).toBe(false);
  });

  it("keeps the desktop preview bridge gate", () => {
    expect(
      canFindOnActivePreviewPage({
        ...base,
        desktopPreviewBridge: true,
        snapshot: null,
        previewFindInPage: false,
      }),
    ).toBe(true);
    expect(
      canFindOnActivePreviewPage({
        ...base,
        desktopPreviewBridge: true,
        previewOpen: false,
      }),
    ).toBe(false);
  });
});
