import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";

import type {
  PreparedToolCall,
  ToolCall,
  ToolContext,
  ToolDefinition,
  ToolPolicyInput,
  ToolResult,
} from "../types.ts";
import {
  attributeOf,
  checkBudget,
  classTokensOf,
  findElements,
  makeRenderBudget,
  parseHtmlDocument,
  quoteNotices,
  textContentOf,
  type HtmlElement,
  type HtmlNode,
  type RenderBudget,
} from "../web/htmlText.ts";
import type { WebTransport } from "../web/transport.ts";
import {
  checkToolArguments,
  denyReason,
  invalidToolArgumentsReason,
  makeDeniedToolCall,
  makeInvalidToolCall,
} from "./paths.ts";
import { decide } from "./policy.ts";

export const webSearchDefinition: ToolDefinition = {
  name: "web_search",
  description:
    "Search the web for facts, docs and references. Use a few short searches, then fetch the best pages with web_fetch. Returns titles, URLs and snippets.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query." },
      max_results: {
        type: "integer",
        minimum: 1,
        maximum: 10,
        description: "Maximum results to return. Defaults to 8.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

const WebSearchArguments = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1)),
  max_results: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(10)),
  ),
});
const decodeWebSearchArguments = Schema.decodeUnknownResult(WebSearchArguments, {
  onExcessProperty: "error",
});

interface SearchResult {
  readonly title?: string;
  readonly url?: string;
  readonly snippet?: string;
}

const DEFAULT_MAX_RESULTS = 8;
const MAX_RESULTS = 10;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_BING_ITEMS = 50;
const TIMEOUT_MS = 20_000;
const MIN_SEARCH_INTERVAL_MS = 1_000;
const MAX_SNIPPET_CHARS = 500;
const MAX_TITLE_CHARS = 300;
const MAX_URL_CHARS = 2_048;
const ACCEPT_HTML = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8";
const ACCEPT_RSS = "application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8";

const errorResult = (output: string): ToolResult => ({ isError: true, output });

const decodeResponse = (bytes: Uint8Array, contentType: string): string => {
  const charset = /charset\s*=\s*["']?([^"';\s]+)/iu.exec(contentType)?.[1]?.trim().toLowerCase();
  if (charset !== undefined) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // Unknown charset labels fall back to UTF-8.
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
};

const takeCharacters = (text: string, count: number): string => {
  if (text.length <= count) return text;
  let end = count;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
};

const truncateTitle = (title: string): string =>
  title.length <= MAX_TITLE_CHARS ? title : `${takeCharacters(title, MAX_TITLE_CHARS - 1)}…`;

const collapse = (value: string): string => value.replace(/\s+/gu, " ").trim();

const isElement = (node: HtmlNode): node is HtmlElement => "tagName" in node;

const parentOf = (node: HtmlNode): HtmlNode | undefined => {
  if (!("parentNode" in node)) return undefined;
  const parent = node.parentNode;
  return parent ?? undefined;
};

const isDuckDuckGoHost = (hostname: string): boolean =>
  hostname === "duckduckgo.com" || hostname.endsWith(".duckduckgo.com");

const decodeDuckDuckGoUrl = (href: string): string | undefined => {
  let parsed: URL;
  try {
    parsed = new URL(href, "https://duckduckgo.com");
  } catch {
    return undefined;
  }
  if (parsed.pathname === "/y.js" || parsed.pathname.endsWith("/y.js")) return undefined;
  if (isDuckDuckGoHost(parsed.hostname) && parsed.pathname.startsWith("/l/")) {
    const target = parsed.searchParams.get("uddg");
    if (target === null) return undefined;
    let decoded = target;
    if (!/^https?:\/\//iu.test(decoded)) {
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // Keep the original value.
      }
    }
    try {
      const url = new URL(decoded);
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
    } catch {
      return undefined;
    }
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (isDuckDuckGoHost(parsed.hostname)) {
    if (parsed.pathname === "/y.js" || parsed.pathname.startsWith("/l/")) return undefined;
  }
  return parsed.href;
};

interface ElementClasses {
  readonly ad: boolean;
  readonly result: boolean;
  readonly resultLink: boolean;
  readonly snippet: boolean;
  readonly noResults: boolean;
}

const makeClassClassifier = () => {
  const cache = new Map<HtmlElement, ElementClasses>();
  return (element: HtmlElement): ElementClasses => {
    let classes = cache.get(element);
    if (classes === undefined) {
      const tokens = classTokensOf(element);
      classes = {
        ad: tokens.includes("result--ad") || tokens.includes("y.js"),
        result: tokens.includes("result") || tokens.includes("results_links"),
        resultLink: tokens.includes("result__a"),
        snippet: tokens.includes("result__snippet"),
        noResults: tokens.includes("no-results"),
      };
      cache.set(element, classes);
    }
    return classes;
  };
};

const isAdResult = (
  anchor: HtmlElement,
  classify: (element: HtmlElement) => ElementClasses,
  budget: RenderBudget,
): boolean => {
  let current: HtmlNode | undefined = anchor;
  while (current !== undefined) {
    if (!checkBudget(budget)) return false;
    if (isElement(current) && classify(current).ad) return true;
    const parent = parentOf(current);
    if (parent === undefined || (isElement(parent) && parent.tagName.toLowerCase() === "body")) {
      break;
    }
    current = parent;
  }
  return false;
};

const closestResultContainer = (
  anchor: HtmlElement,
  classify: (element: HtmlElement) => ElementClasses,
  budget: RenderBudget,
): HtmlNode => {
  let current = parentOf(anchor);
  while (current !== undefined) {
    if (!checkBudget(budget)) return anchor;
    if (isElement(current) && classify(current).result) return current;
    current = parentOf(current);
  }
  return anchor;
};

const findSnippet = (
  container: HtmlNode,
  classify: (element: HtmlElement) => ElementClasses,
  budget: RenderBudget,
): string | undefined => {
  const snippets = findElements(container, (element) => classify(element).snippet, budget);
  const text = snippets.length > 0 ? collapse(textContentOf(snippets[0]!, budget)) : "";
  return text.length > 0 ? text : undefined;
};

const parseDuckDuckGo = (
  html: string,
  maxResults: number,
): { readonly results: ReadonlyArray<SearchResult>; readonly noResults: boolean } => {
  const budget = makeRenderBudget();
  const { document } = parseHtmlDocument(html);
  const classify = makeClassClassifier();
  const anchors = findElements(
    document,
    (element) => element.tagName.toLowerCase() === "a" && classify(element).resultLink,
    budget,
  );
  const results: Array<SearchResult> = [];
  const snippets = new Map<HtmlNode, string | undefined>();
  for (const anchor of anchors) {
    if (results.length >= maxResults) break;
    if (!checkBudget(budget)) break;
    if (isAdResult(anchor, classify, budget)) {
      if (budget.exhausted) break;
      continue;
    }
    const href = attributeOf(anchor, "href");
    if (href === undefined) continue;
    const url = decodeDuckDuckGoUrl(href);
    if (url === undefined || url.length > MAX_URL_CHARS) continue;
    if (!checkBudget(budget)) break;
    const title = collapse(textContentOf(anchor, budget));
    const container = closestResultContainer(anchor, classify, budget);
    if (budget.exhausted) break;
    let snippet = snippets.get(container);
    if (!snippets.has(container)) {
      snippet = findSnippet(container, classify, budget);
      snippets.set(container, snippet);
    }
    if (budget.exhausted) break;
    results.push({
      ...(title.length > 0 ? { title } : {}),
      url,
      ...(snippet === undefined ? {} : { snippet }),
    });
  }
  if (results.length > 0) return { results, noResults: false };
  if (budget.exhausted) return { results: [], noResults: false };
  const text = collapse(textContentOf(document, budget));
  if (budget.exhausted) return { results: [], noResults: false };
  const noResults =
    findElements(document, (element) => classify(element).noResults, budget).length > 0 ||
    /\bno results(?: found)?(?: for| matching)?\b/iu.test(text);
  return { results: [], noResults };
};

const lowercaseAsciiCode = (code: number): number => (code >= 65 && code <= 90 ? code + 32 : code);

const indexOfIgnoreCase = (text: string, needle: string, from: number): number => {
  const first = lowercaseAsciiCode(needle.charCodeAt(0));
  const last = text.length - needle.length;
  for (let index = Math.max(0, from); index <= last; index += 1) {
    if (lowercaseAsciiCode(text.charCodeAt(index)) !== first) continue;
    let offset = 1;
    while (
      offset < needle.length &&
      lowercaseAsciiCode(text.charCodeAt(index + offset)) ===
        lowercaseAsciiCode(needle.charCodeAt(offset))
    ) {
      offset += 1;
    }
    if (offset === needle.length) return index;
  }
  return -1;
};

const isAsciiWordCode = (code: number): boolean =>
  (code >= 48 && code <= 57) ||
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95;

const extractRssField = (block: string, name: string): string => {
  const openTag = `<${name}`;
  const closeTag = `</${name}>`;
  let searchFrom = 0;
  while (true) {
    const start = indexOfIgnoreCase(block, openTag, searchFrom);
    if (start === -1) return "";
    const afterName = start + openTag.length;
    const following = afterName < block.length ? block[afterName]! : "";
    if (following !== ">" && (following.length === 0 || !/\s/u.test(following))) {
      searchFrom = start + 1;
      continue;
    }
    const openEnd = block.indexOf(">", afterName);
    if (openEnd === -1) return "";
    const contentStart = openEnd + 1;
    const closeStart = indexOfIgnoreCase(block, closeTag, contentStart);
    if (closeStart === -1) return "";
    return block.slice(contentStart, closeStart);
  }
};

const decodeMarkupText = (raw: string): string => {
  const parts: Array<string> = [];
  const open = "<![CDATA[";
  const close = "]]>";
  let index = 0;
  while (index < raw.length) {
    const start = raw.indexOf(open, index);
    if (start === -1) {
      parts.push(raw.slice(index));
      break;
    }
    parts.push(raw.slice(index, start));
    const end = raw.indexOf(close, start + open.length);
    if (end === -1) {
      parts.push(raw.slice(start));
      break;
    }
    parts.push(raw.slice(start + open.length, end));
    index = end + close.length;
  }
  const { document } = parseHtmlDocument(`<body>${parts.join("")}</body>`);
  return collapse(textContentOf(document));
};

const parseBingRss = (xml: string): ReadonlyArray<SearchResult> => {
  const results: Array<SearchResult> = [];
  const openTag = "<item";
  const closeTag = "</item>";
  let searchFrom = 0;
  let items = 0;
  while (items < MAX_BING_ITEMS) {
    const start = indexOfIgnoreCase(xml, openTag, searchFrom);
    if (start === -1) break;
    const afterName = start + openTag.length;
    if (afterName < xml.length && isAsciiWordCode(xml.charCodeAt(afterName))) {
      searchFrom = start + 1;
      continue;
    }
    const openEnd = xml.indexOf(">", afterName);
    if (openEnd === -1) break;
    const contentStart = openEnd + 1;
    const closeStart = indexOfIgnoreCase(xml, closeTag, contentStart);
    if (closeStart === -1) break;
    searchFrom = closeStart + closeTag.length;
    items += 1;
    const block = xml.slice(contentStart, closeStart);
    const title = decodeMarkupText(extractRssField(block, "title"));
    const url = decodeMarkupText(extractRssField(block, "link"));
    const snippet = decodeMarkupText(extractRssField(block, "description"));
    if (url.length === 0 || url.length > MAX_URL_CHARS) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    } catch {
      continue;
    }
    results.push({
      ...(title.length > 0 ? { title } : {}),
      url,
      ...(snippet.length > 0 ? { snippet } : {}),
    });
  }
  return results;
};

const queryWordsOf = (query: string): ReadonlyArray<string> =>
  Array.from(
    new Set((query.toLowerCase().match(/[\p{L}]{3,}/gu) ?? []).filter((word) => word.length >= 3)),
  );

const matchesQuery = (item: SearchResult, words: ReadonlyArray<string>): boolean => {
  if (words.length === 0) return true;
  const haystack = `${item.title ?? ""}\n${item.snippet ?? ""}\n${item.url ?? ""}`.toLowerCase();
  const matched = words.filter((word) => haystack.includes(word)).length;
  return matched * 2 >= words.length;
};

interface SearchOutcome {
  readonly kind: "results" | "no-results" | "blocked";
  readonly results?: ReadonlyArray<SearchResult>;
  readonly reason?: string;
}

const duckDuckGoUrl = (query: string): string =>
  `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query.toWellFormed())}`;

const bingRssUrl = (query: string): string =>
  `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query.toWellFormed())}`;

const isBlockedStatus = (status: number): boolean =>
  status === 202 || status === 403 || status === 429;

const hasAnomalyMarkup = (html: string): boolean =>
  /class\s*=\s*["'][^"']*\banomaly\b[^"']*["']|id\s*=\s*["']anomaly["']/iu.test(html);

const searchWeb = Effect.fn("tools.searchWeb")(function* (
  transport: WebTransport,
  query: string,
  maxResults: number,
): Effect.fn.Return<SearchOutcome> {
  const ddg = yield* Effect.result(
    transport.fetch({
      url: duckDuckGoUrl(query),
      accept: ACCEPT_HTML,
      maxBytes: MAX_BODY_BYTES,
      timeoutMs: TIMEOUT_MS,
    }),
  );
  let ddgReason: string;
  if (Result.isFailure(ddg)) {
    ddgReason = `DuckDuckGo: ${ddg.failure.detail}`;
  } else if (isBlockedStatus(ddg.success.status)) {
    ddgReason = `DuckDuckGo blocked (HTTP ${ddg.success.status})`;
  } else if (ddg.success.status >= 400) {
    ddgReason = `DuckDuckGo error (HTTP ${ddg.success.status})`;
  } else {
    const html = decodeResponse(ddg.success.body, ddg.success.contentType);
    if (hasAnomalyMarkup(html)) {
      ddgReason = "DuckDuckGo block page";
    } else {
      const parsed = parseDuckDuckGo(html, maxResults);
      if (parsed.results.length > 0) {
        return { kind: "results", results: parsed.results.slice(0, maxResults) };
      }
      if (parsed.noResults) return { kind: "no-results" };
      ddgReason = "DuckDuckGo returned an unreadable page";
    }
  }

  const bing = yield* Effect.result(
    transport.fetch({
      url: bingRssUrl(query),
      accept: ACCEPT_RSS,
      maxBytes: MAX_BODY_BYTES,
      timeoutMs: TIMEOUT_MS,
    }),
  );
  let bingReason: string;
  if (Result.isFailure(bing)) {
    bingReason = `Bing: ${bing.failure.detail}`;
  } else if (isBlockedStatus(bing.success.status)) {
    bingReason = `Bing blocked (HTTP ${bing.success.status})`;
  } else if (bing.success.status >= 400) {
    bingReason = `Bing error (HTTP ${bing.success.status})`;
  } else {
    const xml = decodeResponse(bing.success.body, bing.success.contentType);
    const items = parseBingRss(xml);
    if (items.length === 0) {
      if (/<(?:rss|channel)\b/iu.test(xml)) return { kind: "no-results" };
      bingReason = "Bing returned an unreadable page";
    } else {
      const words = queryWordsOf(query);
      const kept = items.filter((item) => matchesQuery(item, words));
      if (kept.length === 0) {
        bingReason = "Bing returned unrelated results";
      } else {
        return { kind: "results", results: kept.slice(0, maxResults) };
      }
    }
  }
  return { kind: "blocked", reason: `${ddgReason}; ${bingReason}` };
});

const formatResults = (
  query: string,
  results: ReadonlyArray<SearchResult>,
  context: ToolContext,
): ToolResult => {
  const sanitized = results
    .map((result) => ({
      ...(result.title === undefined
        ? {}
        : { title: truncateTitle(context.redact(quoteNotices(result.title))) }),
      ...(result.url === undefined ? {} : { url: context.redact(quoteNotices(result.url)) }),
      ...(result.snippet === undefined
        ? {}
        : {
            snippet: context.redact(
              takeCharacters(quoteNotices(collapse(result.snippet)), MAX_SNIPPET_CHARS),
            ),
          }),
    }))
    .filter((result) => result.url === undefined || result.url.length <= MAX_URL_CHARS);
  if (sanitized.length === 0) {
    return {
      isError: false,
      output: context.redact(`No results for "${query}".`),
      webResults: [],
    };
  }
  const blocks = sanitized.map((result, index) => {
    const lines = [`${index + 1}. ${result.title ?? result.url ?? "Untitled"}`];
    if (result.url !== undefined) lines.push(`   ${result.url}`);
    if (result.snippet !== undefined && result.snippet.length > 0) {
      lines.push(`   ${result.snippet}`);
    }
    return lines.join("\n");
  });
  return {
    isError: false,
    output: context.redact(blocks.join("\n\n")),
    webResults: sanitized,
  };
};

export const makeWebSearchPrepare = (transport: WebTransport, semaphore: Semaphore.Semaphore) => {
  let lastStartMs: number | undefined;
  const pace = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (lastStartMs !== undefined) {
      const wait = lastStartMs + MIN_SEARCH_INTERVAL_MS - now;
      if (wait > 0) yield* Effect.sleep(Duration.millis(wait));
    }
    lastStartMs = yield* Clock.currentTimeMillis;
  });

  const runSearch = Effect.fnUntraced(function* (
    query: string,
    maxResults: number,
    context: ToolContext,
  ) {
    yield* pace;
    const outcome = yield* searchWeb(transport, query, maxResults);
    if (outcome.kind === "blocked") {
      return errorResult(
        context.redact(
          `Web search is rate limited or blocked right now (${outcome.reason ?? "search unavailable"}). Do not retry at once; fetch a known page with web_fetch or continue with what you know.`,
        ),
      );
    }
    if (outcome.kind === "no-results") {
      return formatResults(query, [], context);
    }
    return formatResults(query, outcome.results ?? [], context);
  });

  return (
    call: ToolCall,
    policy: ToolPolicyInput,
    context: ToolContext,
  ): Effect.Effect<PreparedToolCall> =>
    Effect.sync(() => {
      const checked = checkToolArguments(call, webSearchDefinition.parameters, context);
      if (!checked.ok) {
        return makeInvalidToolCall({
          call,
          display: { kind: "web", subject: context.redact(call.name) },
          reason: checked.reason,
          sessionGrantKey: "web_search",
          parallelSafe: true,
        });
      }
      const decoded = decodeWebSearchArguments(checked.value);
      if (Result.isFailure(decoded)) {
        return makeInvalidToolCall({
          call,
          display: { kind: "web", subject: context.redact(call.name) },
          reason: invalidToolArgumentsReason(context, "web_search", decoded.failure),
          sessionGrantKey: "web_search",
          parallelSafe: true,
        });
      }
      const args = decoded.success;
      const subject = context.redact(args.query);
      const decision = decide("web_search", policy, { webQuery: args.query });
      if (decision.type === "deny") {
        return makeDeniedToolCall({
          call,
          display: { kind: "web", subject },
          reason: denyReason(context, decision.reason),
          sessionGrantKey: "web_search",
          parallelSafe: true,
        });
      }
      const maxResults = Math.min(args.max_results ?? DEFAULT_MAX_RESULTS, MAX_RESULTS);
      return {
        call,
        display: { kind: "web", subject },
        decision,
        parallelSafe: true,
        sessionGrantKey: "web_search",
        run: () => semaphore.withPermits(1)(runSearch(args.query, maxResults, context)),
      };
    });
};
