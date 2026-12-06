import { expect } from "e2e";

import { test, WEB } from "./kcode.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ kcode, app, screen }) => {
    const project = await kcode.project("demo");
    const thread = await kcode.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await kcode.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
