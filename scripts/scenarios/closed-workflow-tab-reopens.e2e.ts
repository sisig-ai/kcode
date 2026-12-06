import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { KCODE_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./kcode.ts";

test(
  "Reopen Closed Tab restores a closed workflow run",
  WEB,
  async ({ kcode, app, browser, screen }) => {
    await kcode.project("demo");
    let previous: boolean | undefined;
    await using _cleanup = {
      [Symbol.asyncDispose]: () =>
        runPromise(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.remove(`${KCODE_HOME}/workflows/closed-tab-report.ts`, { force: true });
            if (previous === undefined) return;
            const client = yield* rpcClient(KCODE_HOME, app.baseUrl ?? "");
            yield* client["server.updateSettings"]({ patch: { workflowsEnabled: previous } });
          }).pipe(Effect.scoped),
        ),
    };
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(KCODE_HOME, "workflows");
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(
          path.join(directory, "closed-tab-report.ts"),
          `export default KCode.workflow("closed-tab-report", { version: 1, payload: Schema.Struct({}) },
          Effect.fn(function* () { yield* KCode.title("Quarterly report"); }));`,
        );
        const client = yield* rpcClient(KCODE_HOME, app.baseUrl ?? "");
        previous = (yield* client["server.getSettings"]({})).workflowsEnabled;
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* makeState(KCODE_HOME).cli([
          "workflow",
          "start",
          "closed-tab-report",
          "--key",
          "one",
        ]);
      }).pipe(Effect.scoped),
    );

    await kcode.open("/workflows");
    const run = screen.getByRole("heading", "Quarterly report", { exact: true });
    await run.waitFor();
    await screen.getByRole("button", "Close Quarterly report").tap();
    await run.waitFor({ state: "hidden" });
    await browser.keyboard.press("ControlOrMeta+Shift+T");
    await app.screenshot("after-reopen-closed-tab");

    await expect(run).toBeVisible();
    await browser.keyboard.press("ControlOrMeta+W");
    await run.waitFor({ state: "hidden" });
    await browser.keyboard.press("ControlOrMeta+Shift+T");
    await expect(run).toBeVisible();
    await app.screenshot("reopened-after-close-shortcut");
  },
);
