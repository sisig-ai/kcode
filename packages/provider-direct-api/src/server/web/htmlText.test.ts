import { describe, expect, it } from "@effect/vitest";
import { defaultTreeAdapter } from "parse5";

import { convertDocument, convertHtml, findElements, parseHtmlDocument } from "./htmlText.ts";

const convert = (html: string) => convertHtml(html, "https://example.com/page");

describe("htmlText", () => {
  it("converts headings, paragraphs, lists, links, code, tables and images", () => {
    const result = convert(`
      <html><head><title> Docs &amp; Guide </title></head><body>
        <h1>Guide</h1>
        <p>Read the <a href="/docs/start">start page</a> and <a href="#part">part</a>.</p>
        <ul>
          <li>One</li>
          <li>Two
            <ol><li>Nested</li></ol>
          </li>
        </ul>
        <pre><code>const a = 1;
const b = 2;</code></pre>
        <p>Use <code>web_fetch</code>.</p>
        <table>
          <thead><tr><th>Name</th><th>Value</th></tr></thead>
          <tbody><tr><td>A</td><td>1</td></tr></tbody>
        </table>
        <img src="x.png" alt="Diagram">
        <img src="y.png" alt=" ">
      </body></html>
    `);
    expect(result.title).toBe("Docs & Guide");
    expect(result.text).toContain("# Guide");
    expect(result.text).toContain(
      "Read the [start page](https://example.com/docs/start) and part.",
    );
    expect(result.text).toContain("- One");
    expect(result.text).toContain("- Two");
    expect(result.text).toContain("  1. Nested");
    expect(result.text).toContain("```\nconst a = 1;\nconst b = 2;\n```");
    expect(result.text).toContain("Use `web_fetch`.");
    expect(result.text).toContain("| Name | Value |");
    expect(result.text).toContain("| --- | --- |");
    expect(result.text).toContain("| A | 1 |");
    expect(result.text).toContain("[image: Diagram]");
    expect(result.text).not.toContain("[image: ]");
    expect(result.text).not.toContain("```\n\n```");
  });

  it("drops hidden elements, scripts, navigation and empty links", () => {
    const result = convert(`
      <body>
        <nav>Navigation</nav>
        <aside>Sidebar</aside>
        <script>alert(1)</script>
        <style>p { color: red; }</style>
        <noscript>No script</noscript>
        <template><p>Template</p></template>
        <svg><text>Vector</text></svg>
        <iframe src="https://example.com">Frame</iframe>
        <form>Form Text<input value="field"><button>Button</button><textarea>Area</textarea></form>
        <p hidden>Hidden attr</p>
        <p aria-hidden="true">Hidden aria</p>
        <div role="navigation">Banner menu</div>
        <p>Visible <a href="javascript:alert(1)">js</a> <a href="">empty</a> and <a href="mailto:a@b.com">mail</a>.</p>
      </body>
    `);
    expect(result.text).not.toContain("Navigation");
    expect(result.text).not.toContain("Sidebar");
    expect(result.text).not.toContain("alert(1)");
    expect(result.text).not.toContain("No script");
    expect(result.text).not.toContain("Template");
    expect(result.text).not.toContain("Vector");
    expect(result.text).not.toContain("Frame");
    expect(result.text).toContain("Form Text");
    expect(result.text).not.toContain("field");
    expect(result.text).not.toContain("Button");
    expect(result.text).not.toContain("Area");
    expect(result.text).not.toContain("Hidden");
    expect(result.text).not.toContain("Banner menu");
    expect(result.text).not.toContain("javascript:");
    expect(result.text).toContain("Visible js empty and mail.");
  });

  it("chooses main content when it holds enough of the page", () => {
    const mainHeavy = convert(`
      <body>
        <main>${"M".repeat(600)}</main>
        <div>${"O".repeat(300)}</div>
      </body>
    `);
    expect(mainHeavy.text).toContain("M".repeat(600));
    expect(mainHeavy.text).not.toContain("O".repeat(300));

    const mainSmall = convert(`
      <body>
        <main>${"M".repeat(100)}</main>
        <div>${"O".repeat(1000)}</div>
      </body>
    `);
    expect(mainSmall.text).toContain("M".repeat(100));
    expect(mainSmall.text).toContain("O".repeat(1000));

    const loneMain = convert(`
      <body>
        <article>${"A".repeat(600)}</article>
        <div>${"O".repeat(1000)}</div>
      </body>
    `);
    expect(loneMain.text).toContain("A".repeat(600));
    expect(loneMain.text).not.toContain("O".repeat(1000));
  });

  it("collapses whitespace and keeps at most one blank line", () => {
    const result = convert(`
      <body>
        <p>  lots    of
          space  </p>
        <div><br><br><br></div>
        <p>next</p>
      </body>
    `);
    expect(result.text).toBe("lots of space\n\nnext");
    expect(result.text).not.toMatch(/\n\n\n/);
  });

  it("handles deeply nested markup without unbounded recursion", () => {
    const depth = 4000;
    const html = `<body>${"<div>".repeat(depth)}deep${"</div>".repeat(depth)}</body>`;
    const result = convert(html);
    expect(result.text).toBe("");

    const listDepth = 100_000;
    const { document } = parseHtmlDocument("<body></body>");
    const body = findElements(document, (element) => element.tagName === "body")[0]!;
    let parent = body;
    for (let level = 0; level < listDepth; level += 1) {
      const list = defaultTreeAdapter.createElement("ul", body.namespaceURI, []);
      const item = defaultTreeAdapter.createElement("li", body.namespaceURI, []);
      defaultTreeAdapter.appendChild(parent, list);
      defaultTreeAdapter.appendChild(list, item);
      parent = item;
    }
    defaultTreeAdapter.appendChild(parent, {
      nodeName: "#text",
      value: "leaf",
      parentNode: parent,
    });
    const list = convertDocument(document, "https://example.com/page");
    expect(list.text.length).toBeGreaterThan(0);
    let maxIndent = 0;
    for (const line of list.text.split("\n")) {
      maxIndent = Math.max(maxIndent, line.length - line.trimStart().length);
    }
    expect(maxIndent).toBeLessThanOrEqual(200);

    for (const nested of [
      `<body>${"<div>".repeat(depth)}deep${"</div>".repeat(depth)}</body>`,
      `<body>${"<a href='/x'>".repeat(depth)}deep${"</a>".repeat(depth)}</body>`,
      `<body>${"<table><tr><td>".repeat(depth)}deep${"</td></tr></table>".repeat(depth)}</body>`,
      `<body>${"<blockquote>".repeat(depth)}deep${"</blockquote>".repeat(depth)}</body>`,
      `<body>${"<ul><li>".repeat(depth)}deep${"</li></ul>".repeat(depth)}</body>`,
    ]) {
      expect(() => convert(nested)).not.toThrow();
    }
  });

  it("stops parsing at a tiny time budget and returns the partial page", () => {
    const html = `<body><p>start</p>${"<p>x</p>".repeat(2500)}<p>end</p></body>`;
    const partial = convertHtml(html, "https://example.com/page", 0);
    expect(partial.complete).toBe(false);
    expect(partial.text).toContain("start");
    expect(partial.text).not.toContain("end");

    const full = convertHtml(html, "https://example.com/page");
    expect(full.complete).toBe(true);
    expect(full.text).toContain("end");
  });

  it("returns incomplete without throwing when the conversion time budget is exhausted", () => {
    const { document } = parseHtmlDocument("<body><p>hello</p></body>");
    const documentResult = convertDocument(document, "https://example.com/page", 0);
    expect(documentResult.complete).toBe(false);
    expect(documentResult.text).toBe("");

    const htmlResult = convertHtml(
      "<body><p>hello</p></body>",
      "https://example.com/page",
      undefined,
      0,
    );
    expect(htmlResult.complete).toBe(false);
  });

  it("does not drop an element whose role attribute is longer than the match limit", () => {
    const result = convert(`<body><p role="${"navigation".padEnd(100, " ")}">visible</p></body>`);
    expect(result.text).toBe("visible");
  });

  it("renders nested empty links once and gives no text", () => {
    const { document } = parseHtmlDocument("<body></body>");
    const body = findElements(document, (element) => element.tagName === "body")[0]!;
    let parent = body;
    const depth = 40;
    for (let level = 0; level < depth; level += 1) {
      const anchor = defaultTreeAdapter.createElement("a", body.namespaceURI, [
        { name: "href", value: "/x" },
      ]);
      defaultTreeAdapter.appendChild(parent, anchor);
      parent = anchor;
    }
    const result = convertDocument(document, "https://example.com/page");
    expect(result.text).toBe("");
  });

  it("renders a pre block with many backtick runs", () => {
    const result = convert(`<body><pre>${"` ".repeat(200_000)}</pre></body>`);
    expect(result.text).toContain("```\n` `");
    expect(result.text.endsWith("` `\n```")).toBe(true);
  });

  it("trims a pre block with a long newline run in linear time", () => {
    const result = convert(`<body><pre>a${"\n".repeat(300_000)}x</pre></body>`);
    expect(result.text).toBe("```\na\n\nx\n```");
  });

  it("keeps outer list items when nested lists are very deep", () => {
    const html = `<body><ul><li>outer${"<ul><li><div>".repeat(1_500)}deep${"</div></li></ul>".repeat(1_500)}</li></ul></body>`;
    const result = convert(html);
    expect(result.text).toContain("- outer");
  });

  it("reports a page as incomplete when rendered text passes the size cap", () => {
    const { document } = parseHtmlDocument("<body></body>");
    const body = findElements(document, (element) => element.tagName === "body")[0]!;
    defaultTreeAdapter.appendChild(body, {
      nodeName: "#text",
      value: "x".repeat(4_000_001),
      parentNode: body,
    });
    const result = convertDocument(document, "https://example.com/page");
    expect(result.complete).toBe(false);
    expect(result.text.length).toBe(4_000_000);
  });

  it("stops rendering at the size cap when links expand the page", () => {
    const html = "<p><a href=x>y</a></p>".repeat(100_000);
    const baseUrl = `https://example.com/${"a".repeat(180)}/`;
    const result = convertHtml(html, baseUrl);
    expect(result.complete).toBe(false);
    expect(result.text.length).toBeLessThanOrEqual(4_000_000);
  });
});
