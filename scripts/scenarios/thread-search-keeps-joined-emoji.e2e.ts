import { expect } from "e2e";

import { test, WEB } from "./kcode.ts";

test("Thread search starts snippets with a whole emoji", WEB, async ({ kcode, app, screen }) => {
  const project = await kcode.project("demo");
  const thread = await kcode.thread({ project, title: "Weekly notes", messages: ["Start"] });
  await kcode.open(thread);

  const composer = screen.getByRole("textbox");
  await composer.fill(`x${"👩‍💻".repeat(6)}--needlesample`);
  await composer.press("Enter");
  await screen.getByText("second fixture turn complete", { exact: false }).waitFor();

  await screen.getByRole("combobox", "Search threads").fill("needlesample");
  const results = screen.getByRole("listbox", "Thread search results");
  await results.getByText("needlesample", { exact: true }).waitFor();
  await app.screenshot("thread-search-snippet");
  await expect(results).toContainText(`…${"👩‍💻".repeat(4)}--needlesample`);
});
