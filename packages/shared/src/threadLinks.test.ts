import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@kcode/contracts";
import { mFallback } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  formatThreadLink,
  guessThreadLinkRef,
  hostedThreadLink,
  parseThreadLinkHref,
  replaceThreadLinks,
  threadLinkCandidates,
  threadLinkRefs,
} from "./threadLinks.ts";
import { relabelThreadLinks } from "./threadLinksCopy.ts";

const ref = (environmentId: string, threadId = "chat-1") => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});
const v1 = (threadId: string) => ({ environmentId: null, threadId: ThreadId.make(threadId) });
const local = EnvironmentId.make("local");
const titlesIn =
  (titles: Record<string, Record<string, string>>) =>
  ({ environmentId, threadId }: ScopedThreadRef) =>
    titles[environmentId]?.[threadId];
const japanese: M = (encodedMsg, options) => {
  const english = mFallback(encodedMsg, options);
  return (
    english === "Thread no longer available" ? "スレッドは利用できなくなりました" : english
  ) as typeof english;
};

describe("thread link destinations", () => {
  it("names a v1 link's thread in the message's environment, as written and then decoded", () => {
    expect(threadLinkCandidates(v1("provider%3A1"), local)).toEqual([
      ref("local", "provider%3A1"),
      ref("local", "provider:1"),
    ]);
  });

  it("opens a v2 link only in its own environment", () => {
    const there = ref("there", "a%3A1");
    expect(threadLinkCandidates(there, local)).toEqual([there, ref("there", "a:1")]);
    expect(guessThreadLinkRef(there, [ref("elsewhere", "a%3A1"), ref("elsewhere", "a:1")])).toBe(
      null,
    );
  });
});

describe("thread links", () => {
  it("takes the ids verbatim, percent escapes included", () => {
    expect(parseThreadLinkHref("kcode-thread://v1/mcp:1234")).toEqual(v1("mcp:1234"));
    expect(parseThreadLinkHref("kcode-thread://v1/thread:delegated-task:mcp%3A1")).toEqual(
      v1("thread:delegated-task:mcp%3A1"),
    );
    expect(parseThreadLinkHref("kcode-thread://v2/env-1/thread:a/b%3A1")).toEqual(
      ref("env-1", "thread:a/b%3A1"),
    );
  });

  it("rejects other links and an empty id", () => {
    expect(parseThreadLinkHref("https://kcode.local")).toBeNull();
    expect(parseThreadLinkHref("kcode-thread://v1/")).toBeNull();
    expect(parseThreadLinkHref("kcode-thread://v1/ ")).toBeNull();
    expect(parseThreadLinkHref("kcode-thread://v2/env-1")).toBeNull();
    expect(parseThreadLinkHref("kcode-thread://v2/env-1/")).toBeNull();
    expect(parseThreadLinkHref("kcode-thread://v2//chat-1")).toBeNull();
  });

  it("titles a v2 link from its own environment and writes it with that title", () => {
    const title = titlesIn({ local: { t1: "Here" }, there: { t1: "There" } });
    expect(
      relabelThreadLinks(
        "<kcode-thread://v2/there/t1> and [old](kcode-thread://v2/local/t1)",
        local,
        title,
      ),
    ).toBe("[There](kcode-thread://v2/there/t1) and [Here](kcode-thread://v2/local/t1)");
  });

  it("turns a v2 link it cannot resolve into plain text, never the raw link", () => {
    expect(
      relabelThreadLinks(
        "<kcode-thread://v2/there/t1>, <kcode-thread://v2/local/t1>, [Old title](kcode-thread://v2/there/t1)",
        local,
        () => undefined,
      ),
    ).toBe("Thread on another machine, Thread no longer available, Old title");
    expect(relabelThreadLinks("[Old](kcode-thread://v1/t1)", local, () => undefined)).toBe(
      "[Old](kcode-thread://v1/t1)",
    );
    expect(
      relabelThreadLinks("See <kcode-thread://v1/gone>", local, () => undefined, japanese),
    ).toBe("See スレッドは利用できなくなりました");
  });

  it("leaves links inside code spans and fences as written", () => {
    const markdown = [
      "Live [old](kcode-thread://v1/t1), literal `[old](kcode-thread://v1/t1)`.",
      "```md",
      "<kcode-thread://v2/local/t1>",
      "```",
      "After <kcode-thread://v2/local/t1>",
    ].join("\n");
    expect(relabelThreadLinks(markdown, local, () => "New")).toBe(
      [
        "Live [New](kcode-thread://v1/t1), literal `[old](kcode-thread://v1/t1)`.",
        "```md",
        "<kcode-thread://v2/local/t1>",
        "```",
        "After [New](kcode-thread://v2/local/t1)",
      ].join("\n"),
    );
    const nested = [
      "> > ```md",
      ">> <kcode-thread://v2/local/t1>",
      ">>```",
      "> > <kcode-thread://v2/local/t1>",
    ];
    expect(relabelThreadLinks(nested.join("\n"), local, () => "New")).toBe(
      [...nested.slice(0, 3), "> > [New](kcode-thread://v2/local/t1)"].join("\n"),
    );
    const deepNested = "> > > > > ```\n> > > > > <kcode-thread://v2/local/t1> ```";
    expect(relabelThreadLinks(deepNested, local, () => "New")).toBe(deepNested);
    const labels: Array<string | undefined> = [];
    const separated = "[Label\u2028> > example](kcode-thread://v1/t1)";
    expect(replaceThreadLinks(separated, (_link, label) => void labels.push(label))).toBe(
      separated,
    );
    expect(labels).toEqual(["Label\u2028> > example"]);
    for (const escaped of [
      "\\``<kcode-thread://v2/env-1/t1>`",
      "\\```<kcode-thread://v2/env-1/t1>``",
    ]) {
      expect(threadLinkRefs(escaped, local)).toEqual([]);
    }
    const indented = "    <kcode-thread://v2/local/demo>\n\nSee <kcode-thread://v2/local/prose>";
    expect(threadLinkRefs(indented, local)).toEqual([ref("local", "prose")]);
    expect(relabelThreadLinks(indented, local, () => "New")).toBe(
      "    <kcode-thread://v2/local/demo>\n\nSee [New](kcode-thread://v2/local/prose)",
    );
    expect(relabelThreadLinks("\t<kcode-thread://v2/local/demo>", local, () => "New")).toBe(
      "\t<kcode-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks(">     <kcode-thread://v2/local/demo>", local, () => "New")).toBe(
      ">     <kcode-thread://v2/local/demo>",
    );
    expect(
      relabelThreadLinks("Intro\n    <kcode-thread://v2/local/prose>", local, () => "New"),
    ).toBe("Intro\n    [New](kcode-thread://v2/local/prose)");
  });

  it("lists the threads a message's links can name, outside code", () => {
    expect(
      threadLinkRefs(
        "<kcode-thread://v2/there/t1> [a](kcode-thread://v1/t%3A2) `<kcode-thread://v2/code/kcode>`",
        local,
      ),
    ).toEqual([ref("there", "t1"), ref("local", "t%3A2"), ref("local", "t:2")]);
  });

  it("lists a message's thread links on runtimes whose matchAll omits named groups, such as Hermes", () => {
    const matchAll = String.prototype.matchAll;
    using _hermes = vi.spyOn(String.prototype, "matchAll").mockImplementation(function (
      this: string,
      regexp: RegExp,
    ) {
      return matchAll.call(this, regexp).map((match) => {
        delete match.groups;
        return match;
      });
    });
    expect(
      threadLinkRefs("<kcode-thread://v2/local/t1> [a](kcode-thread://v2/there/t2)", local),
    ).toEqual([ref("local", "t1"), ref("there", "t2")]);
  });

  it("writes a titleless autolink that opens that exact thread", () => {
    const link = formatThreadLink(ref("env-1", "thread:delegated-task:mcp%3A1"));
    expect(link).toBe("<kcode-thread://v2/env-1/thread:delegated-task:mcp%3A1>");
    expect(parseThreadLinkHref(link.slice(1, -1))).toEqual(
      ref("env-1", "thread:delegated-task:mcp%3A1"),
    );
  });
});

describe("hosted thread links", () => {
  it("escapes every id character a sentence or path could claim, and reads it back", () => {
    const thread = ref("env.1", "thread:delegated/mcp%3A1.");
    const link = hostedThreadLink(thread);
    expect(link).toBe("https://app.kcode.local/threads/env%2E1/thread%3Adelegated%2Fmcp%253A1%2E");
    expect(parseThreadLinkHref(link)).toEqual({ ...thread, hosted: true });
    expect(hostedThreadLink(thread, "https://preview.kcode.local/")).toMatch(
      /^https:\/\/preview\.kcode\.codes\/threads\//,
    );

    const literal = ref("local", "task%3A1");
    const literalUrl = hostedThreadLink(literal);
    expect(literalUrl).toBe("https://app.kcode.local/threads/local/task%253A1");
    expect(threadLinkCandidates(parseThreadLinkHref(literalUrl)!, local)).toEqual([literal]);
    expect(threadLinkRefs(literalUrl, local)).toEqual([literal]);
    expect(relabelThreadLinks(literalUrl, local, titlesIn({ local: { "task:1": "Other" } }))).toBe(
      "Thread no longer available",
    );
    expect(
      relabelThreadLinks(
        literalUrl,
        local,
        titlesIn({ local: { "task%3A1": "Literal", "task:1": "Other" } }),
      ),
    ).toBe("[Literal](kcode-thread://v2/local/task%3A1)");
  });

  it("reads only a bare thread path on the hosted app", () => {
    expect(parseThreadLinkHref("https://app.kcode.local/threads/env-1/thread-1")).toEqual({
      ...ref("env-1", "thread-1"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.kcode.local/threads/env.1/task.foo")).toEqual({
      ...ref("env.1", "task.foo"),
      hosted: true,
    });
    expect(parseThreadLinkHref("https://app.kcode.local/threads/local/task.")).toBeNull();
    expect(
      parseThreadLinkHref("https://app.kcode.local/threads/env-1/thread-1?prompt=go"),
    ).toBeNull();
    expect(parseThreadLinkHref("https://app.kcode.local/threads/env-1/thread-1/extra")).toBeNull();
    expect(parseThreadLinkHref("https://app.kcode.local/threads/env-1")).toBeNull();
    expect(parseThreadLinkHref("https://app.kcode.local/env-1/thread-1")).toBeNull();
    expect(parseThreadLinkHref("https://evil.test/threads/env-1/thread-1")).toBeNull();
  });

  it("titles hosted links in every Markdown form and writes them as v2 links", () => {
    const title = titlesIn({ there: { t1: "There" }, local: { "task.foo": "Dotted" } });
    expect(
      relabelThreadLinks(
        [
          "See https://app.kcode.local/threads/there/t1.",
          "See https://app.kcode.local/threads/local/task.foo.",
          "[old](https://app.kcode.local/threads/there/t1)",
          "<https://app.kcode.local/threads/there/t1>",
          "`https://app.kcode.local/threads/there/t1`",
          "https://app.kcode.local/threads/there/t1?prompt=go",
          "https://app.kcode.local/threads/local/task.foo?prompt=go",
          "https://app.kcode.local/threads/local/task.foo/extra",
        ].join("\n"),
        local,
        title,
      ),
    ).toBe(
      [
        "See [There](kcode-thread://v2/there/t1).",
        "See [Dotted](kcode-thread://v2/local/task.foo).",
        "[There](kcode-thread://v2/there/t1)",
        "[There](kcode-thread://v2/there/t1)",
        "`https://app.kcode.local/threads/there/t1`",
        "https://app.kcode.local/threads/there/t1?prompt=go",
        "https://app.kcode.local/threads/local/task.foo?prompt=go",
        "https://app.kcode.local/threads/local/task.foo/extra",
      ].join("\n"),
    );
    expect(
      relabelThreadLinks("https://app.kcode.local/threads/there/t1", local, () => undefined),
    ).toBe("Thread on another machine");
    expect(threadLinkRefs("Open https://app.kcode.local/threads/there/t%3A1", local)).toEqual([
      ref("there", "t:1"),
    ]);
    expect(threadLinkRefs("https://app.kcode.local/threads/local/task.foo", local)).toEqual([
      ref("local", "task.foo"),
    ]);
    expect(
      threadLinkRefs("https://app.kcode.local/threads/local/task.foo?prompt=go", local),
    ).toEqual([]);
  });
});
