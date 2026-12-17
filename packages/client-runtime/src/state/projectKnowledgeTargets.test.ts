import { EnvironmentId, ProjectId } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildProjectKnowledgeTargets } from "./projectKnowledgeTargets.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const linkedC = EnvironmentId.make("env-c");
const linkedD = EnvironmentId.make("env-d");

describe("buildProjectKnowledgeTargets", () => {
  it("lists connected machines first with their projects, then linked machines once", () => {
    const targets = buildProjectKnowledgeTargets({
      connected: [
        {
          environmentId: envA,
          label: "Laptop",
          projects: [{ projectId: ProjectId.make("p1"), title: "Web App" }],
        },
        {
          environmentId: envB,
          label: "Server",
          projects: [{ projectId: ProjectId.make("p2"), title: "API" }],
        },
      ],
      linked: [
        {
          viaEnvironmentId: envA,
          environments: [
            { environmentId: envB, label: "Server" },
            { environmentId: linkedC, label: "Workstation" },
          ],
        },
        {
          viaEnvironmentId: envB,
          environments: [
            { environmentId: linkedC, label: "Workstation" },
            { environmentId: linkedD, label: "Cloud VM" },
          ],
        },
      ],
    });

    expect(targets).toEqual([
      {
        environmentId: envA,
        label: "Laptop",
        state: "connected",
        projects: [{ projectId: ProjectId.make("p1"), title: "Web App" }],
      },
      {
        environmentId: envB,
        label: "Server",
        state: "connected",
        projects: [{ projectId: ProjectId.make("p2"), title: "API" }],
      },
      {
        environmentId: linkedC,
        label: "Workstation",
        state: "linked",
        viaEnvironmentId: envA,
        projects: [],
      },
      {
        environmentId: linkedD,
        label: "Cloud VM",
        state: "linked",
        viaEnvironmentId: envB,
        projects: [],
      },
    ]);
  });

  it("ignores links whose host is not connected and duplicate connected input", () => {
    const targets = buildProjectKnowledgeTargets({
      connected: [
        { environmentId: envA, label: "Laptop", projects: [] },
        { environmentId: envA, label: "Duplicate", projects: [] },
      ],
      linked: [
        {
          viaEnvironmentId: envB,
          environments: [{ environmentId: linkedC, label: "Ignored" }],
        },
      ],
    });
    expect(targets).toEqual([
      { environmentId: envA, label: "Laptop", state: "connected", projects: [] },
    ]);
  });
});
