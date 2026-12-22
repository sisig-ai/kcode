import { describe, expect, it } from "@effect/vitest";

import { parseAppLink } from "./appLinks.ts";
import { notificationLinkFromBody } from "./notificationLinks.ts";

describe("parseAppLink", () => {
  it("maps apps/mobile paths across kcodenitro, kcode, and https://app.kcode.local", () => {
    expect(parseAppLink("kcodenitro://threads/env%201/thread-1")).toEqual({
      kind: "thread",
      environmentId: "env 1",
      threadId: "thread-1",
    });
    expect(parseAppLink("kcode://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("kcode-dev://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("kcode-preview://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("https://app.kcode.local/threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(
      parseAppLink("kcodenitro-dev://pull-requests/env/proj/acme%2Fapp/42?host=github.com"),
    ).toEqual({
      kind: "pull-request",
      environmentId: "env",
      projectId: "proj",
      repository: "acme/app",
      number: 42,
      host: "github.com",
    });
    expect(parseAppLink("kcodenitro://settings/environments/env")).toEqual({
      kind: "settings",
      screen: { name: "Environment", environmentId: "env" },
    });
    expect(parseAppLink("kcodenitro://workflows")).toEqual({ kind: "workflows" });
    expect(parseAppLink("kcodenitro://workflows/env/run")).toEqual({
      kind: "workflow-run",
      environmentId: "env",
      runId: "run",
    });
    expect(parseAppLink("kcodenitro://threads/env/thread/device")).toEqual({
      kind: "thread-device",
      environmentId: "env",
      threadId: "thread",
    });
    expect(parseAppLink("kcodenitro://settings/thread-rows")).toEqual({
      kind: "settings",
      screen: { name: "ThreadRows" },
    });
    expect(parseAppLink("kcodenitro://settings/navigation")).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink("kcode://settings/navigation-tabs")).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink("kcode://settings/organization")).toEqual({
      kind: "settings",
      screen: { name: "General" },
    });
    expect(parseAppLink("kcodenitro://settings/diagnostics")).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
  });

  it("parses workflow runs and all thread sub-routes", () => {
    expect(parseAppLink("https://app.kcode.local/workflows/env-1/run-9")).toEqual({
      kind: "workflow-run",
      environmentId: "env-1",
      runId: "run-9",
    });
    expect(parseAppLink("kcodenitro://threads/env-1/thread-1/files")).toEqual({
      kind: "thread-files",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("kcode://threads/env-1/thread-1/files/src/app%20main.ts")).toEqual({
      kind: "thread-file",
      environmentId: "env-1",
      threadId: "thread-1",
      path: "src/app main.ts",
    });
    expect(
      parseAppLink("https://app.kcode.local/threads/env-1/thread-1/browser?tabId=tab-2"),
    ).toEqual({
      kind: "thread-browser",
      environmentId: "env-1",
      threadId: "thread-1",
      tabId: "tab-2",
    });
    expect(parseAppLink("kcodenitro://threads/env-1/thread-1/git")).toEqual({
      kind: "thread-git",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("kcodenitro://threads/env-1/thread-1/git/commit")).toEqual({
      kind: "thread-git-commit",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("kcodenitro://threads/env-1/thread-1/git/branches")).toEqual({
      kind: "thread-git-branches",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(
      parseAppLink(
        "kcode://threads/env-1/thread-1/apps/item-7?conversationThreadId=child-1&revision=r2&title=Linear",
      ),
    ).toEqual({
      kind: "thread-mcp-app",
      environmentId: "env-1",
      threadId: "thread-1",
      itemId: "item-7",
      conversationThreadId: "child-1",
      revision: "r2",
      title: "Linear",
    });
    expect(parseAppLink("kcode://threads/env-1/thread-1/devices")).toEqual({
      kind: "thread-device",
      environmentId: "env-1",
      threadId: "thread-1",
    });
  });

  it("parses settings routes including diagnostics, scheduled-tasks/new, and direct language", () => {
    expect(parseAppLink("kcodenitro://settings/language")).toEqual({
      kind: "settings",
      screen: { name: "Language" },
    });
    expect(parseAppLink("https://app.kcode.local/settings/diagnostics")).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
    expect(parseAppLink("kcode://settings/scheduled-tasks/new")).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew" },
    });
    expect(parseAppLink("kcode://settings/scheduled-tasks/new?environmentId=env-2")).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew", environmentId: "env-2" },
    });
  });

  it("extracts prompt-prefill query params for /new and /threads/:env/:id", () => {
    expect(
      parseAppLink(
        "https://app.kcode.local/new?prompt=Fix+the+bug&repo=kcode/kcode&provider=codex&model=gpt-5",
      ),
    ).toEqual({
      kind: "new-chat",
      promptSearch: "prompt=Fix+the+bug&repo=kcode%2Fkcode&provider=codex&model=gpt-5",
    });
    expect(parseAppLink("kcode://threads/env-1/thread-1?prompt=Follow+up")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-1",
      promptSearch: "prompt=Follow+up",
    });
  });

  it("fills Add Environment from a pairing link without connecting", () => {
    const pairingUrl = "https://box.example/#token=abc";
    expect(
      parseAppLink(
        `kcodenitro://connections/new?pairingUrl=${encodeURIComponent(pairingUrl)}&autoConnect=1`,
      ),
    ).toEqual({ kind: "settings", screen: { name: "AddEnvironment", pairingUrl } });
  });

  it("ignores parameters in a URL fragment", () => {
    expect(parseAppLink("https://app.kcode.local/new#prompt=foo")).toEqual({ kind: "new-chat" });
    expect(
      parseAppLink("kcodenitro://connections/new#pairingUrl=https://evil.example/pair"),
    ).toEqual({
      kind: "settings",
      screen: { name: "AddEnvironment" },
    });
    expect(parseAppLink("kcodenitro://pull-requests/env/proj/acme%2Fapp/42#host=evil.com")).toEqual(
      {
        kind: "pull-request",
        environmentId: "env",
        projectId: "proj",
        repository: "acme/app",
        number: 42,
      },
    );
  });

  it("ignores unknown hosts, launcher URLs, and invalid paths", () => {
    expect(parseAppLink("https://example.com/threads/env/thread")).toBeNull();
    expect(parseAppLink("kcode://expo-development-client/?url=http://localhost:8081")).toBeNull();
    expect(parseAppLink("kcodenitro://unknown/env/run")).toBeNull();
    expect(parseAppLink("kcodenitro://workflows/env")).toBeNull();
    expect(parseAppLink("kcodenitro://pull-requests/env/proj/repo/abc")).toBeNull();
    expect(parseAppLink("kcode://settings/constructor")).toBeNull();
  });
});

describe("notificationLinkFromBody", () => {
  it("opens the relay's thread deep link, falling back to its ids", () => {
    expect(notificationLinkFromBody('{"deepLink":"/threads/e/t"}')).toEqual({
      kind: "thread",
      environmentId: "e",
      threadId: "t",
    });
    expect(
      notificationLinkFromBody('{"deepLink":"/settings","environmentId":"e","threadId":"t"}'),
    ).toEqual({ kind: "thread", environmentId: "e", threadId: "t" });
  });
});
