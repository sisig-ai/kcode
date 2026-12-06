import {
  MAESTRO_PROJECT_ID,
  ProjectId,
  SUITES_PROJECT_ID,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@kcode/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { MaestroThreadFinderRows, maestroFinderThreads } from "./MaestroThreadFinder";
import type { MaestroThreadFinderRow } from "./maestro.logic";

vi.mock("gt-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("gt-react")>();
  const format = (value: unknown) =>
    typeof value === "object" && value !== null ? Object.values(value).join(" ") : String(value);
  const gt = (strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>) =>
    strings.reduce(
      (out, part, index) => `${out}${part}${index < values.length ? format(values[index]) : ""}`,
      "",
    );
  return {
    ...actual,
    T: ({ children }: { readonly children?: React.ReactNode }) => children,
    useGT: () => gt,
    useMessages: () => actual.mFallback,
  };
});

const env = "env-local" as EnvironmentId;
const ref = (threadId: string): ScopedThreadRef => ({
  environmentId: env,
  threadId: threadId as ThreadId,
});

const rows: ReadonlyArray<MaestroThreadFinderRow> = [
  {
    ref: ref("thread-running"),
    title: "Fix the failing test",
    updatedAt: "2026-02-01T00:00:00Z",
    running: true,
    snippet: "…expected 2 to be 3…",
  },
  {
    ref: ref("thread-idle"),
    title: "Rewrite the sidebar",
    updatedAt: "2026-01-01T00:00:00Z",
    running: false,
    snippet: null,
  },
];

function renderRows(overrides: {
  readonly rows?: ReadonlyArray<MaestroThreadFinderRow>;
  readonly query?: string;
  readonly steeringThreadKey?: string | null;
}): string {
  return renderToStaticMarkup(
    <MaestroThreadFinderRows
      rows={overrides.rows ?? rows}
      isSearching={false}
      query={overrides.query ?? ""}
      steeringThreadKey={overrides.steeringThreadKey ?? null}
      onOpen={vi.fn()}
      onStartSteer={vi.fn()}
      onCancelSteer={vi.fn()}
      onSteer={vi.fn()}
    />,
  );
}

describe("MaestroThreadFinderRows", () => {
  it("renders one row per thread with its state and search snippet", () => {
    const markup = renderRows({});

    expect(markup).toContain("Fix the failing test");
    expect(markup).toContain("Rewrite the sidebar");
    expect(markup).toContain("…expected 2 to be 3…");
    expect(markup).toContain('aria-label="Running"');
    expect(markup).toContain('aria-label="Idle"');
    // Open and steer affordances are per row.
    expect(markup).toContain('aria-label="Open Fix the failing test"');
    expect(markup).toContain('aria-label="Steer Rewrite the sidebar"');
    expect(markup).not.toContain("data-maestro-steer-input");
  });

  it("reveals the steer composer only for the chosen row", () => {
    const markup = renderRows({ steeringThreadKey: `${env}:thread-running` });

    expect(markup).toContain("data-maestro-steer-input");
    expect(markup).toContain('aria-label="Message for Fix the failing test"');
    expect(markup).not.toContain('aria-label="Message for Rewrite the sidebar"');
    // The active row's affordance flips to cancel.
    expect(markup).toContain('aria-label="Cancel steer"');
  });

  it("explains an empty search instead of showing a blank list", () => {
    const markup = renderRows({ rows: [], query: " nothing-here " });
    expect(markup).toContain("No threads match");
  });

  it("says there are no threads before a search runs", () => {
    expect(renderRows({ rows: [], query: "" })).toContain("No threads yet.");
  });
});

describe("maestroFinderThreads", () => {
  it("lists the user's threads and keeps every agent chat out", () => {
    const threads = [
      { projectId: ProjectId.make("project-web") },
      { projectId: MAESTRO_PROJECT_ID },
      { projectId: SUITES_PROJECT_ID },
    ];

    expect(maestroFinderThreads(threads)).toEqual([{ projectId: ProjectId.make("project-web") }]);
  });
});
