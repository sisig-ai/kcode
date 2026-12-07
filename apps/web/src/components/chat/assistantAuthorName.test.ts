import { MAESTRO_PROJECT_ID, SUITES_PROJECT_ID } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { coordinatorCompactTraces } from "./assistantAuthorName";

const BOTH_SHOWN = { showMaestroTraces: true, showSuiteTraces: true };
const NONE_SHOWN = { showMaestroTraces: false, showSuiteTraces: false };

describe("coordinatorCompactTraces", () => {
  it("follows only Maestro's own toggle", () => {
    expect(coordinatorCompactTraces(MAESTRO_PROJECT_ID, NONE_SHOWN)).toBe(true);
    expect(coordinatorCompactTraces(MAESTRO_PROJECT_ID, BOTH_SHOWN)).toBe(false);
    expect(
      coordinatorCompactTraces(MAESTRO_PROJECT_ID, {
        showMaestroTraces: true,
        showSuiteTraces: false,
      }),
    ).toBe(false);
  });

  it("follows only Suites' own toggle", () => {
    expect(coordinatorCompactTraces(SUITES_PROJECT_ID, NONE_SHOWN)).toBe(true);
    expect(coordinatorCompactTraces(SUITES_PROJECT_ID, BOTH_SHOWN)).toBe(false);
    expect(
      coordinatorCompactTraces(SUITES_PROJECT_ID, {
        showMaestroTraces: false,
        showSuiteTraces: true,
      }),
    ).toBe(false);
  });

  it("never compacts regular coding threads", () => {
    expect(coordinatorCompactTraces("project-1", NONE_SHOWN)).toBe(false);
    expect(coordinatorCompactTraces(null, NONE_SHOWN)).toBe(false);
    expect(coordinatorCompactTraces(undefined, BOTH_SHOWN)).toBe(false);
  });
});
