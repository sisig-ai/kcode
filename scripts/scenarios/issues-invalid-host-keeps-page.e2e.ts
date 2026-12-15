import { expect } from "e2e";

import { test, WEB } from "./kcode.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ kcode, app, browser }) => {
  await kcode.project("demo");
  await kcode.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
