import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentProject } from "@kcode/client-runtime/state/models";
import type { EnvironmentConnectionPhase } from "@kcode/client-runtime/connection";
import { EnvironmentId } from "@kcode/contracts";
import { pullRequestFallbackEnvironment } from "./pullRequestEnvironmentFallback";

const project = (environmentId: string, id: string, canonicalKey: string) =>
  ({
    environmentId,
    id,
    repositoryIdentity: { canonicalKey },
  }) as unknown as EnvironmentProject;

const projects = [
  project("laptop", "kcode", "github.com/kcode/kcode"),
  project("desktop", "other", "github.com/kcode/other"),
  project("server", "kcode-copy", "github.com/kcode/kcode"),
];
const target = {
  environmentId: "laptop",
  projectId: "kcode",
  repository: "kcode/kcode",
  host: "github.com",
};
const environment = (
  environmentId: string,
  connectionState: EnvironmentConnectionPhase = "connected",
  isEnabled = true,
) => ({ environmentId: EnvironmentId.make(environmentId), connectionState, isEnabled });

describe("pullRequestFallbackEnvironment", () => {
  it("moves to a connected copy of the repository when the original is down", () => {
    expect(
      pullRequestFallbackEnvironment(target, projects, [
        environment("desktop"),
        environment("server"),
      ]),
    ).toEqual({ environmentId: "server", projectId: "kcode-copy" });
  });

  it("stays put while the original is connected or nothing else holds the repository", () => {
    expect(
      pullRequestFallbackEnvironment(target, projects, [
        environment("laptop"),
        environment("server"),
      ]),
    ).toBe(null);
    expect(pullRequestFallbackEnvironment(target, projects, [environment("desktop")])).toBe(null);
  });
});
