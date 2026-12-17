import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  ProjectId,
} from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  projectKnowledgePickerModel,
  type ProjectKnowledgePickerEnvironment,
  type ProjectKnowledgePickerLinkedEnvironment,
  type ProjectKnowledgePickerProject,
} from "./projectKnowledgeProjects";

const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");
const projectA = ProjectId.make("project-a");
const scratchProject = ProjectId.make("scratch");
const anEnvironment = (
  environmentId: EnvironmentId,
  label: string,
  enabled: boolean,
  options: { readonly connected?: boolean; readonly scratchWorkspaceRoot?: string } = {},
): ProjectKnowledgePickerEnvironment => ({
  environmentId,
  label,
  connected: options.connected ?? true,
  serverConfig: {
    settings: { ...DEFAULT_SERVER_SETTINGS, projectKnowledge: { enabled } },
    scratchWorkspaceRoot: options.scratchWorkspaceRoot,
  },
});

const project = (
  environmentId: EnvironmentId,
  id: ProjectId,
  title: string,
  workspaceRoot: string,
): ProjectKnowledgePickerProject => ({
  environmentId,
  id,
  title,
  workspaceRoot,
});

describe("project knowledge picker model", () => {
  it("groups eligible projects by enabled connected environment and hides coordinator and scratch projects", () => {
    const model = projectKnowledgePickerModel(
      [
        anEnvironment(environmentA, "Laptop", true, { scratchWorkspaceRoot: "/tmp/scratch" }),
        anEnvironment(environmentB, "Server", true),
      ],
      [
        project(environmentA, projectA, "Web App", "/code/web"),
        project(environmentA, scratchProject, "Scratch", "/tmp/scratch"),
        project(environmentA, MAESTRO_PROJECT_ID, "Maestro", "/code/maestro"),
        project(environmentB, projectA, "Web App", "/code/web"),
      ],
    );

    expect(model.connectedEnvironments).toBe(2);
    expect(model.knowledgeEnabledEnvironments).toBe(2);
    expect(model.showEnvironmentLabels).toBe(true);
    expect(model.sections.map((section) => section.label)).toEqual(["Laptop", "Server"]);
    expect(model.sections[0]?.projects.map((entry) => entry.title)).toEqual(["Web App"]);
    expect(model.sections[1]?.projects.map((entry) => entry.title)).toEqual(["Web App"]);
  });

  it("reports no enabled environment when the setting is off or the machine is disconnected", () => {
    const model = projectKnowledgePickerModel(
      [
        anEnvironment(environmentA, "Laptop", false),
        anEnvironment(environmentB, "Server", true, { connected: false }),
      ],
      [project(environmentA, projectA, "Web App", "/code/web")],
    );

    expect(model.knowledgeEnabledEnvironments).toBe(0);
    expect(model.sections).toEqual([]);
    expect(model.showEnvironmentLabels).toBe(false);
  });

  it("reports no sections when the setting is on but only ineligible projects exist", () => {
    const model = projectKnowledgePickerModel(
      [anEnvironment(environmentA, "Laptop", true)],
      [project(environmentA, MAESTRO_PROJECT_ID, "Maestro", "/code/maestro")],
    );

    expect(model.knowledgeEnabledEnvironments).toBe(1);
    expect(model.sections).toEqual([]);
  });

  it("lists a linked machine the app is not connected to as its own connect section", () => {
    const environmentC = EnvironmentId.make("environment-c");
    const linked: ProjectKnowledgePickerLinkedEnvironment = {
      viaEnvironmentId: environmentA,
      environmentId: environmentC,
      label: "Build box",
    };
    const model = projectKnowledgePickerModel(
      [anEnvironment(environmentA, "Laptop", true)],
      [project(environmentA, projectA, "Web App", "/code/web")],
      [linked],
    );

    expect(model.sections).toEqual([
      {
        environmentId: environmentA,
        label: "Laptop",
        projects: [project(environmentA, projectA, "Web App", "/code/web")],
      },
      {
        environmentId: environmentC,
        label: "Build box",
        projects: [],
        linkedViaEnvironmentId: environmentA,
      },
    ]);
  });

  it("lists a machine the app is already connected to only as connected", () => {
    const model = projectKnowledgePickerModel(
      [anEnvironment(environmentA, "Laptop", true), anEnvironment(environmentB, "Server", true)],
      [project(environmentB, projectA, "API", "/code/api")],
      [{ viaEnvironmentId: environmentA, environmentId: environmentB, label: "Linked server" }],
    );

    expect(model.sections).toEqual([
      {
        environmentId: environmentB,
        label: "Server",
        projects: [project(environmentB, projectA, "API", "/code/api")],
      },
    ]);
  });

  it("lists a linked machine once and ignores links from a disconnected environment", () => {
    const environmentC = EnvironmentId.make("environment-c");
    const environmentD = EnvironmentId.make("environment-d");
    const model = projectKnowledgePickerModel(
      [
        anEnvironment(environmentA, "Laptop", true),
        anEnvironment(environmentB, "Server", true),
        anEnvironment(environmentD, "Old box", true, { connected: false }),
      ],
      [],
      [
        { viaEnvironmentId: environmentA, environmentId: environmentC, label: "Build box" },
        { viaEnvironmentId: environmentB, environmentId: environmentC, label: "Build box again" },
        { viaEnvironmentId: environmentD, environmentId: environmentC, label: "From offline" },
      ],
    );

    expect(model.sections).toEqual([
      {
        environmentId: environmentC,
        label: "Build box",
        projects: [],
        linkedViaEnvironmentId: environmentA,
      },
    ]);
  });
});
