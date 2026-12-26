import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { CodexDeviceCodeSignIn } from "./CodexSetupSection";

const url = "https://auth.openai.com/codex/device";

function buttonByText(container: HTMLElement, label: string) {
  return (
    [...container.querySelectorAll("button")].find(
      (element) =>
        element.textContent?.trim() === label || element.getAttribute("aria-label") === label,
    ) ?? null
  );
}

it("shows the device code and sign-in link, and copies both", async () => {
  await using screen = await render(
    <CodexDeviceCodeSignIn
      interaction={{ type: "deviceCode", id: "deviceCode", url, userCode: "ABCD-1234" }}
      disabled={false}
    />,
  );
  const { container } = screen;
  expect(container.textContent).toContain("ABCD-1234");
  expect(container.textContent).toContain(url);
  expect(container.querySelector("input")).toBeNull();

  const written: Array<string> = [];
  using _clipboard = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockImplementation(async (value) => {
      written.push(String(value));
    });

  const code = buttonByText(container, "Copy code");
  expect(code).not.toBeNull();
  await act(async () => code!.click());
  expect(written).toEqual(["ABCD-1234"]);

  const link = buttonByText(container, "Copy link");
  expect(link).not.toBeNull();
  await act(async () => link!.click());
  expect(written).toEqual(["ABCD-1234", url]);
});
