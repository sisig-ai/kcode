import type { McpToolExposureMode } from "@kcode/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";
export const TOOL_BATCH = "tool_batch";

/** What a deferring client lists before it searches. Pi's extension declares the same set. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  // Listed eagerly; its EnabledWhen hides it until the thread's advisor resolves active.
  "kcode_advisor",
  TOOL_SEARCH,
  TOOL_BATCH,
]);

const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([...DIRECT_TOOLS, TOOL_CALL]);

// Every thread needs the tools it works with named in its persona, so a coordinator chat gets them
// up front: hiding them behind tool search costs its first turns.
const THREAD_DIRECT_TOOLS: ReadonlyArray<string> = [
  "kcode_thread_list",
  "kcode_thread_read",
  "kcode_thread_send",
  "kcode_thread_search",
  "kcode_thread_launch",
  "kcode_project_list",
  "kcode_environment_links",
];

export const MAESTRO_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "maestro_memory_read",
  "maestro_memory_write",
  "maestro_recall",
  "maestro_search",
  "maestro_settings_read",
  "maestro_settings_update",
  "kcode_suite_list",
  "suite_wiki_index",
  "suite_wiki_read",
  "suite_wiki_search",
  "suite_kanban_list",
  "suite_kanban_search",
  "suite_kanban_read",
  "suite_kanban_upsert",
  "suite_kanban_comment",
  "suite_kanban_link",
  ...THREAD_DIRECT_TOOLS,
]);

// A Suite agent's persona names these, and a member thread is pointed at its artifacts.
export const SUITE_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "suite_memory_read",
  "suite_memory_search",
  "suite_memory_write",
  "suite_thread_list",
  "suite_thread_adopt",
  "suite_thread_remove",
  "suite_goal_update",
  "suite_commitment_open",
  "suite_commitment_update",
  "suite_commitment_close",
  "suite_commitment_list",
  "suite_recall",
  "suite_artifact_list",
  "suite_artifact_read",
  "suite_artifact_search",
  "suite_artifact_write",
  "suite_artifact_delete",
  "suite_wiki_index",
  "suite_wiki_read",
  "suite_wiki_search",
  "suite_kanban_list",
  "suite_kanban_search",
  "suite_kanban_read",
  "suite_kanban_upsert",
  "suite_kanban_comment",
  "suite_kanban_link",
  "kcode_maestro_send",
  ...THREAD_DIRECT_TOOLS,
]);

// The project tools that name their counterparts directly, matching each Suite twin's exposure.
export const PROJECT_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "project_recall",
  "project_memory_read",
  "project_memory_search",
  "project_memory_write",
  "project_artifact_list",
  "project_artifact_read",
  "project_artifact_search",
  "project_artifact_write",
  "project_artifact_delete",
]);

const MAX_RESULTS = 10;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and, in dynamic mode, lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
      options?: { readonly mode?: McpToolExposureMode | undefined },
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
      directTools?: ReadonlySet<string>,
    ) => boolean;
  }
>()("kcode/mcp/McpToolExposure") {}

const score = (
  tool: Pick<SearchableTool, "name" | "description">,
  terms: ReadonlyArray<string>,
) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export const make = (
  tools: () => ReadonlyArray<SearchableTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, options) {
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter(Boolean);
      if (
        options?.mode === "deferred-proxy" &&
        terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")
      ) {
        terms.push("schedule_task");
      }
      const found = tools()
        .filter(
          (tool) =>
            tool.name !== TOOL_SEARCH &&
            tool.name !== TOOL_CALL &&
            tool.name !== TOOL_BATCH &&
            (tool.isEnabled === undefined || tool.isEnabled()),
        )
        .map((tool) => ({ tool, score: score(tool, terms) }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_RESULTS)
        .map((match) => match.tool);
      if (options?.mode === "deferred-proxy") {
        const results: Array<ListedTool> = [];
        for (const tool of found) {
          const withSchema: ListedTool = {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
          if (utf8Bytes({ tools: [...results, withSchema] }) <= MAX_PROXY_SCHEMA_BYTES) {
            results.push(withSchema);
            continue;
          }
          const compact: ListedTool = { name: tool.name, description: tool.description };
          if (utf8Bytes({ tools: [...results, compact] }) <= MAX_PROXY_SCHEMA_BYTES) {
            results.push(compact);
            continue;
          }
          if (results.length === 0) {
            results.push({
              name: tool.name,
              description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
            });
          }
          break;
        }
        return results;
      }
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return found.map(({ name, description }) => ({ name, description }));
    }),
    isListed: (providerSessionId, tool, mode = "deferred", directTools) => {
      if (directTools?.has(tool) === true) return true;
      return mode === "deferred-proxy"
        ? PROXY_DIRECT_TOOLS.has(tool)
        : DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true;
    },
  });
};
