import { expect } from "e2e";

import { test, WEB } from "./kcode.ts";

test(
  "A response fork gets its title in the app's language",
  WEB,
  async ({ kcode, app, screen }) => {
    const project = await kcode.project("demo");
    const thread = await kcode.thread({ project, title: "Notizen", messages: ["first"] });
    await kcode.open("/settings/general");
    await screen.getByLabel("Language", { exact: true }).tap({ timeout: 120_000 });
    await screen.getByText("Deutsch", { exact: true }).tap();
    await screen.getByLabel("Sprache", { exact: true }).waitFor();

    await kcode.open(thread);
    await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();
    await screen.getByRole("button", "Ab dieser Antwort forken").first().tap();
    const forkActions = screen.getByRole("button", "Thread-Aktionen für Fork von Notizen");

    await app.screenshot("german-fork-title");
    await expect(forkActions).toBeVisible();
  },
);
