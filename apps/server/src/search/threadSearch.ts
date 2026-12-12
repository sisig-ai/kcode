import {
  MAESTRO_PROJECT_ID,
  OrchestratorMcpFailure,
  SUITES_PROJECT_ID,
  ProjectId,
  ThreadId,
} from "@kcode/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  MARKDOWN_LINK,
  messageSearchText,
  nonPlaceholderMessageCondition,
  readableSearchText,
  searchableThreadCondition,
} from "../orchestration-v2/messageSearchIndex.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import { fuse } from "./fusion.ts";
import { semanticHits } from "./index.ts";

export type ThreadSearchCallerScope =
  | {
      readonly kind: "maestro";
      readonly threadId?: ThreadId | undefined;
      readonly suiteId?: string | undefined;
    }
  | { readonly kind: "thread"; readonly threadId: ThreadId }
  | { readonly kind: "linked" }
  | { readonly kind: "external" };

export interface ThreadSearchCallerHit {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly source: "title" | "user" | "assistant";
  readonly snippet?: string | undefined;
  readonly score: number;
  readonly suiteId?: string | undefined;
  readonly messageCreatedAt?: string | null | undefined;
}

const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });

/** Canonical and authorization failures stay failures; only interruption passes through. */
const orUnavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchCause((cause): Effect.Effect<A, OrchestratorMcpFailure, R> =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(unavailable()),
    ),
  );

const notCoordinatorProject = (sql: SqlClient.SqlClient) =>
  sql`threads.project_id <> ${MAESTRO_PROJECT_ID} AND threads.project_id <> ${SUITES_PROJECT_ID}`;

/** Token lists bind as JSON arrays for `json_each`, encoded through Schema like the other searches. */
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** An archived local Suite confers no membership; a Suite with no local row is not archived here. */
const suiteNotArchived = (sql: SqlClient.SqlClient, suiteColumn: string) =>
  sql.literal(
    `NOT EXISTS (SELECT 1 FROM suites AS archived_suites WHERE archived_suites.suite_id = ${suiteColumn} AND archived_suites.archived_at IS NOT NULL)`,
  );

/**
 * A Suite's identity is where it lives, not its bare id: a local Suite, or a
 * mirror copy keyed by the home environment and link session that own it.
 * Distinct homes or sessions may reuse one suite id without colliding.
 */
const localSuiteKey = (suiteId: string): string => JSON.stringify(["local", suiteId]);
const mirrorSuiteKey = (
  homeEnvironmentId: string,
  suiteId: string,
  linkSessionId: string,
): string => JSON.stringify(["mirror", homeEnvironmentId, suiteId, linkSessionId]);

const localSuiteIdsOf = (keys: ReadonlySet<string>): string[] =>
  [...keys].flatMap((key) => {
    const parsed = JSON.parse(key) as [string, string];
    return parsed[0] === "local" ? [parsed[1]] : [];
  });

const mirrorTriplesOf = (keys: ReadonlySet<string>) =>
  [...keys].flatMap((key) => {
    const parsed = JSON.parse(key) as [string, string, string, string];
    return parsed[0] === "mirror"
      ? [{ homeEnvironmentId: parsed[1], suiteId: parsed[2], linkSessionId: parsed[3] }]
      : [];
  });

/**
 * Only a local thread credential arrives with the server-derived Maestro
 * flag; `authorize` rechecks the thread's project before trusting either.
 * A linked client never acts on a thread id from a header: it is confined
 * to unsuited threads, sender or not, so it cannot claim a local thread.
 */
export const searchScopeForCaller = (input: {
  readonly threadId?: ThreadId | undefined;
  readonly maestro?: boolean | undefined;
  readonly linked?: boolean | undefined;
}): ThreadSearchCallerScope => {
  if (input.linked === true) return { kind: "linked" };
  if (input.threadId === undefined) return { kind: "external" };
  return input.maestro === true
    ? { kind: "maestro", threadId: input.threadId }
    : { kind: "thread", threadId: input.threadId };
};

interface ScopeAuthorization {
  /** Undefined means every eligible thread; an empty list means none. */
  readonly allowedThreadIds: ReadonlyArray<ThreadId> | undefined;
  /** The caller's own qualified Suites, for a thread caller. Empty otherwise. */
  readonly callerSuiteKeys: ReadonlySet<string>;
  /** Qualified local Suite for a Maestro filter; only its threads may match. */
  readonly suiteKey: string | undefined;
  /** Unfiltered Maestro never returns archived local Suite members. */
  readonly excludeArchivedLocalMembers: boolean;
  /** Thread, linked and downgraded-Maestro callers match only their own Suites. */
  readonly restrictToCallerSuites: boolean;
}

interface MembershipRow {
  readonly threadId: string;
  readonly kind: string;
  readonly suiteId: string;
  readonly homeEnvironmentId: string;
  readonly linkSessionId: string;
  readonly archived: number;
}

const keyOfMembership = (row: MembershipRow): string =>
  row.kind === "mirror"
    ? mirrorSuiteKey(row.homeEnvironmentId, row.suiteId, row.linkSessionId)
    : localSuiteKey(row.suiteId);

const suiteIdsOfThread = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  environmentId: string,
  threadId: ThreadId,
) {
  const rows = yield* sql<MembershipRow>`
    SELECT thread_id AS "threadId", 'local' AS kind, suite_id AS "suiteId",
      '' AS "homeEnvironmentId", '' AS "linkSessionId", 0 AS archived
    FROM suite_threads
    WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
      AND ${suiteNotArchived(sql, "suite_threads.suite_id")}
    UNION
    SELECT thread_id, 'mirror', suite_id, home_environment_id, link_session_id, 0
    FROM suite_mirror_threads
    WHERE thread_id = ${threadId}
    UNION
    SELECT coordinator_thread_id, 'local', suite_id, '', '', 0 FROM suites
    WHERE coordinator_thread_id = ${threadId} AND archived_at IS NULL
  `;
  return new Set<string>(rows.map(keyOfMembership));
});

interface ThreadSuites {
  /** Every qualified membership, archived local Suites included. */
  readonly qualified: ReadonlySet<string>;
  /** Bare Suite id for the hit, when a non-archived membership labels it. */
  readonly suiteId: string | undefined;
  readonly hasArchivedLocal: boolean;
}

const suiteMapForThreads = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  environmentId: string,
  threadIds: ReadonlyArray<string>,
) {
  const byThread = new Map<
    string,
    {
      qualified: Set<string>;
      suiteId: string | undefined;
      displayRank: number;
      hasArchivedLocal: boolean;
    }
  >();
  if (threadIds.length === 0) return new Map<string, ThreadSuites>();
  const idsJson = encodeIds([...threadIds]);
  const rows = yield* sql<MembershipRow>`
    SELECT thread_id AS "threadId", kind, suite_id AS "suiteId",
      home_environment_id AS "homeEnvironmentId", link_session_id AS "linkSessionId", archived FROM (
      SELECT thread_id, 'local' AS kind, suite_id, '' AS home_environment_id, '' AS link_session_id,
        CASE WHEN EXISTS (
          SELECT 1 FROM suites AS archived_suites
          WHERE archived_suites.suite_id = suite_threads.suite_id
            AND archived_suites.archived_at IS NOT NULL
        ) THEN 1 ELSE 0 END AS archived
      FROM suite_threads
      WHERE environment_id = ${environmentId}
        AND thread_id IN (SELECT value FROM json_each(${idsJson}))
      UNION ALL
      SELECT thread_id, 'mirror', suite_id, home_environment_id, link_session_id, 0
      FROM suite_mirror_threads
      WHERE thread_id IN (SELECT value FROM json_each(${idsJson}))
      UNION ALL
      SELECT coordinator_thread_id AS thread_id, 'local', suite_id, '', '', 0 FROM suites
      WHERE coordinator_thread_id IN (SELECT value FROM json_each(${idsJson}))
        AND archived_at IS NULL
    )
  `;
  for (const row of rows) {
    const entry = byThread.get(row.threadId) ?? {
      qualified: new Set<string>(),
      suiteId: undefined,
      displayRank: Number.POSITIVE_INFINITY,
      hasArchivedLocal: false,
    };
    entry.qualified.add(keyOfMembership(row));
    const archivedLocal = row.kind === "local" && row.archived === 1;
    if (archivedLocal) entry.hasArchivedLocal = true;
    const rank = archivedLocal ? Number.POSITIVE_INFINITY : row.kind === "local" ? 0 : 1;
    if (rank < entry.displayRank) {
      entry.displayRank = rank;
      entry.suiteId = row.suiteId;
    }
    byThread.set(row.threadId, entry);
  }
  return new Map<string, ThreadSuites>(
    [...byThread].map(([threadId, entry]) => [
      threadId,
      {
        qualified: entry.qualified,
        suiteId: entry.suiteId,
        hasArchivedLocal: entry.hasArchivedLocal,
      },
    ]),
  );
});

const authorize = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  environmentId: string,
  scope: ThreadSearchCallerScope,
  projectId: ProjectId | undefined,
) {
  const noSuites = {
    callerSuiteKeys: new Set<string>(),
    suiteKey: undefined,
    excludeArchivedLocalMembers: false,
    restrictToCallerSuites: false,
  };
  if (scope.kind === "external") {
    return { allowedThreadIds: undefined, ...noSuites };
  }
  if (scope.kind === "maestro") {
    // A named local caller must sit in the Maestro project, read fresh; the
    // flag alone never suffices. Internal Maestro search names no thread and
    // its handler has already required both. A mismatch is a thread caller.
    const verified =
      scope.threadId === undefined
        ? true
        : (yield* sql<{ readonly projectId: string }>`
              SELECT project_id AS "projectId" FROM orchestration_v2_projection_threads
              WHERE thread_id = ${scope.threadId}
            `)[0]?.projectId === MAESTRO_PROJECT_ID;
    if (verified) {
      if (scope.suiteId === undefined) {
        // Every eligible thread except archived local Suite members, which
        // must not surface untagged: they leave before any ranking limit.
        const rows = yield* sql<{ readonly threadId: string }>`
          SELECT threads.thread_id AS "threadId"
          FROM orchestration_v2_projection_threads AS threads
          INNER JOIN projection_projects AS projects
            ON projects.project_id = threads.project_id
          WHERE ${searchableThreadCondition(sql, "threads")}
            AND ${notCoordinatorProject(sql)}
            AND projects.deleted_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM suite_threads AS st
              WHERE st.environment_id = ${environmentId} AND st.thread_id = threads.thread_id
                AND EXISTS (
                  SELECT 1 FROM suites AS archived_suites
                  WHERE archived_suites.suite_id = st.suite_id
                    AND archived_suites.archived_at IS NOT NULL
                )
            )
        `;
        return {
          allowedThreadIds: [...new Set(rows.map((row) => ThreadId.make(row.threadId)))],
          callerSuiteKeys: new Set<string>(),
          suiteKey: undefined,
          excludeArchivedLocalMembers: true,
          restrictToCallerSuites: false,
        };
      }
      // Home Suite members only: a foreign mirror reusing this Suite id is a
      // different Suite and never matches. An archived Suite has none.
      const rows = yield* sql<{ readonly threadId: string }>`
        SELECT threads.thread_id AS "threadId"
        FROM orchestration_v2_projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE ${searchableThreadCondition(sql, "threads")}
          AND ${notCoordinatorProject(sql)}
          AND projects.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM suites AS archived_suites
            WHERE archived_suites.suite_id = ${scope.suiteId}
              AND archived_suites.archived_at IS NOT NULL
          )
          AND threads.thread_id IN (
            SELECT thread_id FROM suite_threads
            WHERE environment_id = ${environmentId} AND suite_id = ${scope.suiteId}
          )
      `;
      return {
        allowedThreadIds: [...new Set(rows.map((row) => ThreadId.make(row.threadId)))],
        callerSuiteKeys: new Set<string>(),
        suiteKey: localSuiteKey(scope.suiteId),
        excludeArchivedLocalMembers: false,
        restrictToCallerSuites: false,
      };
    }
  }
  // A thread caller, or a linked client with no caller Suites, read fresh:
  // unsuited threads and threads whose every membership is the caller's own.
  const callerThreadId =
    scope.kind === "thread"
      ? scope.threadId
      : scope.kind === "maestro"
        ? scope.threadId
        : undefined;
  const callerSuiteKeys =
    callerThreadId === undefined
      ? new Set<string>()
      : yield* suiteIdsOfThread(sql, environmentId, callerThreadId);
  const callerLocalJson = encodeIds(localSuiteIdsOf(callerSuiteKeys));
  const callerMirrors = mirrorTriplesOf(callerSuiteKeys);
  const callerHomesJson = encodeIds(callerMirrors.map((triple) => triple.homeEnvironmentId));
  const callerMirrorSuitesJson = encodeIds(callerMirrors.map((triple) => triple.suiteId));
  const callerLinksJson = encodeIds(callerMirrors.map((triple) => triple.linkSessionId));
  const rows = yield* sql<{ readonly threadId: string }>`
    SELECT threads.thread_id AS "threadId"
    FROM orchestration_v2_projection_threads AS threads
    INNER JOIN projection_projects AS projects
      ON projects.project_id = threads.project_id
    WHERE ${searchableThreadCondition(sql, "threads")}
      AND ${notCoordinatorProject(sql)}
      AND projects.deleted_at IS NULL
      AND (${projectId ?? null} IS NULL OR threads.project_id = ${projectId ?? null})
      AND NOT EXISTS (
        SELECT 1 FROM suite_threads AS st
        WHERE st.environment_id = ${environmentId} AND st.thread_id = threads.thread_id
          AND st.suite_id NOT IN (SELECT value FROM json_each(${callerLocalJson}))
      )
      AND NOT EXISTS (
        SELECT 1 FROM suite_mirror_threads AS mt
        WHERE mt.thread_id = threads.thread_id
          AND NOT EXISTS (
            SELECT 1 FROM json_each(${callerHomesJson}) AS homes
            INNER JOIN json_each(${callerMirrorSuitesJson}) AS suites
              ON suites.key = homes.key
            INNER JOIN json_each(${callerLinksJson}) AS links
              ON links.key = homes.key
            WHERE homes.value = mt.home_environment_id
              AND suites.value = mt.suite_id
              AND links.value = mt.link_session_id
          )
      )
  `;
  return {
    allowedThreadIds: rows.map((row) => ThreadId.make(row.threadId)),
    callerSuiteKeys,
    suiteKey: undefined,
    excludeArchivedLocalMembers: false,
    restrictToCallerSuites: true,
  };
});

const isAuthorized = (
  authorization: ScopeAuthorization,
  suites: ThreadSuites | undefined,
): boolean => {
  if (authorization.suiteKey !== undefined)
    return suites?.qualified.has(authorization.suiteKey) === true;
  if (authorization.excludeArchivedLocalMembers && suites?.hasArchivedLocal === true) return false;
  if (!authorization.restrictToCallerSuites) return true;
  if (suites === undefined || suites.qualified.size === 0) return true;
  return [...suites.qualified].every((key) => authorization.callerSuiteKeys.has(key));
};

interface ThreadRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
}

const rehydrateTitles = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<string>,
  projectId: ProjectId | undefined,
) {
  const byId = new Map<string, ThreadRow>();
  if (threadIds.length === 0) return byId;
  const idsJson = encodeIds([...threadIds]);
  const rows = yield* sql<ThreadRow>`
    SELECT
      threads.thread_id AS "threadId",
      threads.project_id AS "projectId",
      json_extract(threads.payload_json, '$.title') AS title
    FROM orchestration_v2_projection_threads AS threads
    INNER JOIN projection_projects AS projects
      ON projects.project_id = threads.project_id
    WHERE ${searchableThreadCondition(sql, "threads")}
      AND ${notCoordinatorProject(sql)}
      AND projects.deleted_at IS NULL
      AND (${projectId ?? null} IS NULL OR threads.project_id = ${projectId ?? null})
      AND threads.thread_id IN (SELECT value FROM json_each(${idsJson}))
  `;
  for (const row of rows) byId.set(row.threadId, row);
  return byId;
});

interface MessageRow extends ThreadRow {
  readonly messageId: string;
  readonly source: string;
  readonly text: string | null;
  readonly messageCreatedAt: string | null;
}

const rehydrateMessages = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  messageIds: ReadonlyArray<string>,
  projectId: ProjectId | undefined,
) {
  const byId = new Map<string, MessageRow>();
  if (messageIds.length === 0) return byId;
  const idsJson = encodeIds([...messageIds]);
  const rows = yield* sql<MessageRow>`
    SELECT
      messages.message_id AS "messageId",
      messages.thread_id AS "threadId",
      threads.project_id AS "projectId",
      json_extract(threads.payload_json, '$.title') AS title,
      messages.role AS source,
      ${messageSearchText(sql)} AS text,
      messages.created_at AS "messageCreatedAt"
    FROM orchestration_v2_projection_messages AS messages
    INNER JOIN orchestration_v2_projection_threads AS threads
      ON threads.thread_id = messages.thread_id
    INNER JOIN projection_projects AS projects
      ON projects.project_id = threads.project_id
    WHERE ${searchableThreadCondition(sql, "threads")}
      AND ${notCoordinatorProject(sql)}
      AND projects.deleted_at IS NULL
      AND (${projectId ?? null} IS NULL OR threads.project_id = ${projectId ?? null})
      AND messages.message_id IN (SELECT value FROM json_each(${idsJson}))
      AND messages.streaming = 0
      AND json_valid(messages.payload_json)
      AND (
        messages.role = 'assistant'
        OR (
          messages.role = 'user'
          AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'
        )
      )
      AND ${nonPlaceholderMessageCondition(sql, "messages")}
      AND messages.message_id NOT LIKE 'async-answer:%'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS runs
        WHERE runs.run_id = messages.run_id
          AND (
            runs.status = 'rolled_back'
            OR (
              runs.status = 'cancelled'
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items AS items
                WHERE items.thread_id = messages.thread_id
                  AND items.type IN ('user_message', 'assistant_message')
                  AND json_valid(items.payload_json)
                  AND json_extract(items.payload_json, '$.messageId') = +messages.message_id
                  AND items.run_id = runs.run_id
                  AND (
                    json_extract(items.payload_json, '$.inputIntent') IS NOT 'queued_turn'
                    OR json_extract(runs.payload_json, '$.startedAt') IS NOT NULL
                  )
              )
            )
          )
      )
  `;
  for (const row of rows) byId.set(row.messageId, row);
  return byId;
});

/**
 * Lexical plus semantic thread search for one caller. Authorization is fresh
 * and applied before both candidate limits; semantic hits are rehydrated
 * against the canonical threads and messages before they are returned.
 */
export const searchThreadsForCaller = Effect.fn("search.searchThreadsForCaller")(function* (input: {
  readonly query: string;
  readonly limit: number;
  readonly projectId?: ProjectId | undefined;
  readonly scope: ThreadSearchCallerScope;
}) {
  const sql = yield* SqlClient.SqlClient;
  const threadSearch = yield* ThreadSearch.ThreadSearch;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;
  const limit = Math.max(1, Math.min(50, Math.trunc(input.limit) || 1));

  const authorization = yield* orUnavailable(
    authorize(sql, environmentId, input.scope, input.projectId),
  );
  const allowed =
    authorization.allowedThreadIds === undefined
      ? undefined
      : new Set(authorization.allowedThreadIds.map((id) => String(id)));

  const { matches: lexical } = yield* threadSearch
    .searchThreads({
      query: input.query,
      limit,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(authorization.allowedThreadIds === undefined
        ? {}
        : { allowedThreadIds: authorization.allowedThreadIds }),
    })
    .pipe(Effect.mapError(() => unavailable()));

  // Missing, corrupt or failed semantic data falls back to the lexical hits.
  const semantic = yield* semanticHits({
    query: input.query,
    domain: "thread",
    limit,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(authorization.allowedThreadIds === undefined
      ? {}
      : { allowedThreadIds: authorization.allowedThreadIds }),
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed([] as const),
    ),
  );

  const fused = fuse(
    lexical.map((match) => String(match.threadId)),
    semantic.map((hit) => ({ id: String(hit.id), score: hit.score })),
    limit,
  );
  if (fused.length === 0) return [];

  const lexicalById = new Map(lexical.map((match) => [String(match.threadId), match] as const));
  const semanticByThread = new Map<string, (typeof semantic)[number]>();
  for (const hit of semantic) {
    const id = String(hit.id);
    if (!semanticByThread.has(id)) semanticByThread.set(id, hit);
  }

  const semanticOnly = fused
    .map((hit) => hit.id)
    .filter((id) => !lexicalById.has(id))
    .filter((id) => allowed === undefined || allowed.has(id));
  const messages = yield* orUnavailable(
    rehydrateMessages(
      sql,
      semanticOnly.flatMap((id) => {
        const messageId = semanticByThread.get(id)?.messageId;
        return messageId === undefined ? [] : [String(messageId)];
      }),
      input.projectId,
    ),
  );
  const titles = yield* orUnavailable(
    rehydrateTitles(
      sql,
      semanticOnly.filter((id) => semanticByThread.get(id)?.messageId === undefined),
      input.projectId,
    ),
  );

  const suiteByThread = yield* orUnavailable(
    suiteMapForThreads(
      sql,
      environmentId,
      fused.map((hit) => hit.id),
    ),
  );

  const results: ThreadSearchCallerHit[] = [];
  for (const hit of fused) {
    const suites = suiteByThread.get(hit.id);
    if (!isAuthorized(authorization, suites)) continue;
    const suiteId = suites?.suiteId;
    const common = {
      threadId: ThreadId.make(hit.id),
      score: hit.score,
      ...(suiteId === undefined ? {} : { suiteId }),
    };
    const lexicalHit = lexicalById.get(hit.id);
    if (lexicalHit !== undefined) {
      results.push({
        ...common,
        projectId: lexicalHit.projectId,
        title: lexicalHit.title,
        source: lexicalHit.source,
        ...(lexicalHit.snippet === undefined ? {} : { snippet: lexicalHit.snippet }),
        ...(lexicalHit.messageCreatedAt === undefined
          ? {}
          : { messageCreatedAt: lexicalHit.messageCreatedAt }),
      });
      continue;
    }
    const semanticHit = semanticByThread.get(hit.id);
    if (semanticHit === undefined) continue;
    if (semanticHit.messageId !== undefined) {
      const row = messages.get(String(semanticHit.messageId));
      if (row === undefined || row.threadId !== hit.id) continue;
      if (row.source !== "user" && row.source !== "assistant") continue;
      const body = row.text ?? "";
      const text = withoutWebhookUrlToken(
        (readableSearchText(body) ?? body).replace(MARKDOWN_LINK, "$2"),
      );
      const offset = Math.max(0, Math.min(semanticHit.offset, text.length));
      results.push({
        ...common,
        projectId: ProjectId.make(row.projectId),
        title: row.title,
        source: row.source,
        snippet: ThreadSearch.buildSearchSnippet(text, offset),
        messageCreatedAt: row.messageCreatedAt,
      });
    } else {
      const row = titles.get(hit.id);
      if (row === undefined) continue;
      results.push({
        ...common,
        projectId: ProjectId.make(row.projectId),
        title: row.title,
        source: "title",
      });
    }
  }
  return results.slice(0, limit);
});
