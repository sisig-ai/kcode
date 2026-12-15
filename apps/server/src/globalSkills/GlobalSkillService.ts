/**
 * User-defined reusable procedures ("Global Skills") stored on this environment, keyed by slug.
 *
 * A delete leaves a tombstone row so a stale peer cannot bring the skill back. Usage is counted per
 * machine and summed on read, which lets peers merge counts without losing either side's history.
 */
import {
  type AgentInstructions,
  type AgentInstructionsUpdateInput,
  type EnvironmentId,
  EnvironmentId as EnvironmentIdSchema,
  type GlobalSkill,
  type GlobalSkillCreateInput,
  type GlobalSkillDeleteInput,
  GlobalSkillError,
  type GlobalSkillListResult,
  type GlobalSkillSlug,
  GlobalSkillSlug as GlobalSkillSlugSchema,
  type GlobalSkillUpdateInput,
  type ThreadId,
  ThreadId as ThreadIdSchema,
} from "@kcode/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest over records already in hand.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

export const GlobalSkillRecord = Schema.Struct({
  slug: GlobalSkillSlugSchema,
  name: Schema.String,
  description: Schema.String,
  content: Schema.String,
  enabled: Schema.Boolean,
  revision: Schema.Int,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  createdByThreadId: Schema.NullOr(ThreadIdSchema),
  updatedByThreadId: Schema.NullOr(ThreadIdSchema),
  sourceEnvironmentId: EnvironmentIdSchema,
  deletedAt: Schema.NullOr(Schema.String),
});
export type GlobalSkillRecord = typeof GlobalSkillRecord.Type;

export const GlobalSkillUsageRecord = Schema.Struct({
  slug: GlobalSkillSlugSchema,
  environmentId: EnvironmentIdSchema,
  useCount: Schema.Int,
  lastUsedAt: Schema.String,
});
export type GlobalSkillUsageRecord = typeof GlobalSkillUsageRecord.Type;

export const GlobalSkillSnapshot = Schema.Struct({
  stamp: Schema.String,
  skills: Schema.Array(GlobalSkillRecord),
  usage: Schema.Array(GlobalSkillUsageRecord),
});
export type GlobalSkillSnapshot = typeof GlobalSkillSnapshot.Type;

export const GlobalSkillMergeInput = Schema.Struct({
  skills: Schema.Array(GlobalSkillRecord),
  usage: Schema.Array(GlobalSkillUsageRecord),
});
export type GlobalSkillMergeInput = typeof GlobalSkillMergeInput.Type;

export const AgentInstructionsRecord = Schema.Struct({
  content: Schema.String,
  replaceGlobal: Schema.Boolean,
  updatedAt: Schema.String,
  updatedByThreadId: Schema.NullOr(ThreadIdSchema),
  sourceEnvironmentId: EnvironmentIdSchema,
});
export type AgentInstructionsRecord = typeof AgentInstructionsRecord.Type;

/** Two machines agree on the instructions exactly when this matches. */
export const agentInstructionsStamp = (record: AgentInstructionsRecord | undefined): string =>
  record === undefined ? "" : `${record.updatedAt}|${record.sourceEnvironmentId}`;

export interface GlobalSkillServiceShape {
  readonly list: (input?: {
    readonly includeDisabled?: boolean;
    readonly query?: string;
  }) => Effect.Effect<ReadonlyArray<GlobalSkill>, GlobalSkillError>;
  readonly get: (slug: string) => Effect.Effect<GlobalSkill, GlobalSkillError>;
  readonly create: (
    input: GlobalSkillCreateInput & { readonly threadId?: ThreadId },
  ) => Effect.Effect<GlobalSkill, GlobalSkillError>;
  readonly update: (
    input: GlobalSkillUpdateInput & { readonly threadId?: ThreadId },
  ) => Effect.Effect<GlobalSkill, GlobalSkillError>;
  readonly remove: (
    input: GlobalSkillDeleteInput & { readonly threadId?: ThreadId },
  ) => Effect.Effect<{ readonly slug: string; readonly deleted: boolean }, GlobalSkillError>;
  readonly recordUse: (slug: string) => Effect.Effect<GlobalSkill, GlobalSkillError>;
  readonly subscribeList: () => Stream.Stream<GlobalSkillListResult, GlobalSkillError>;
  readonly changes: Stream.Stream<void>;
  readonly snapshot: () => Effect.Effect<GlobalSkillSnapshot, GlobalSkillError>;
  readonly merge: (
    input: GlobalSkillMergeInput,
  ) => Effect.Effect<{ readonly changed: boolean }, GlobalSkillError>;
  readonly agentInstructions: () => Effect.Effect<AgentInstructions, GlobalSkillError>;
  readonly updateAgentInstructions: (
    input: AgentInstructionsUpdateInput & { readonly threadId?: ThreadId },
  ) => Effect.Effect<AgentInstructions, GlobalSkillError>;
  readonly subscribeAgentInstructions: () => Stream.Stream<AgentInstructions, GlobalSkillError>;
  readonly agentInstructionsRecord: () => Effect.Effect<
    AgentInstructionsRecord | undefined,
    GlobalSkillError
  >;
  readonly mergeAgentInstructions: (
    record: AgentInstructionsRecord,
  ) => Effect.Effect<{ readonly changed: boolean }, GlobalSkillError>;
}

export class GlobalSkillService extends Context.Service<
  GlobalSkillService,
  GlobalSkillServiceShape
>()("kcode/globalSkills/GlobalSkillService") {}

interface SkillRow {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly enabled: number;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdByThreadId: string | null;
  readonly updatedByThreadId: string | null;
  readonly sourceEnvironmentId: string;
  readonly useCount: number;
  readonly lastUsedAt: string | null;
}

interface SkillRecordRow {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly enabled: number;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdByThreadId: string | null;
  readonly updatedByThreadId: string | null;
  readonly sourceEnvironmentId: string;
  readonly deletedAt: string | null;
}

interface UsageRecordRow {
  readonly slug: string;
  readonly environmentId: string;
  readonly useCount: number;
  readonly lastUsedAt: string;
}

interface AgentInstructionsRow {
  readonly content: string;
  readonly replaceGlobal: number;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
  readonly sourceEnvironmentId: string;
}

const SKILL_COLUMNS = `
  gs.slug, gs.name, gs.description, gs.content, gs.enabled, gs.revision,
  gs.created_at AS "createdAt", gs.updated_at AS "updatedAt",
  gs.created_by_thread_id AS "createdByThreadId",
  gs.updated_by_thread_id AS "updatedByThreadId",
  gs.source_environment_id AS "sourceEnvironmentId"
`;

const isGlobalSkillSlug = Schema.is(GlobalSkillSlugSchema);

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const toSkill = (row: SkillRow): GlobalSkill => ({
  slug: row.slug as GlobalSkillSlug,
  name: row.name,
  description: row.description,
  content: row.content,
  enabled: row.enabled === 1,
  revision: row.revision,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  createdByThreadId: row.createdByThreadId === null ? null : (row.createdByThreadId as ThreadId),
  updatedByThreadId: row.updatedByThreadId === null ? null : (row.updatedByThreadId as ThreadId),
  sourceEnvironmentId: row.sourceEnvironmentId as EnvironmentId,
  useCount: row.useCount,
  lastUsedAt: row.lastUsedAt,
});

const toRecord = (row: SkillRecordRow): GlobalSkillRecord => ({
  slug: row.slug as GlobalSkillSlug,
  name: row.name,
  description: row.description,
  content: row.content,
  enabled: row.enabled === 1,
  revision: row.revision,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  createdByThreadId: row.createdByThreadId === null ? null : (row.createdByThreadId as ThreadId),
  updatedByThreadId: row.updatedByThreadId === null ? null : (row.updatedByThreadId as ThreadId),
  sourceEnvironmentId: row.sourceEnvironmentId as EnvironmentId,
  deletedAt: row.deletedAt,
});

const toUsageRecord = (row: UsageRecordRow): GlobalSkillUsageRecord => ({
  slug: row.slug as GlobalSkillSlug,
  environmentId: row.environmentId as EnvironmentId,
  useCount: row.useCount,
  lastUsedAt: row.lastUsedAt,
});

const toAgentInstructionsRecord = (row: AgentInstructionsRow): AgentInstructionsRecord => ({
  content: row.content,
  replaceGlobal: row.replaceGlobal === 1,
  updatedAt: row.updatedAt,
  updatedByThreadId: row.updatedByThreadId === null ? null : (row.updatedByThreadId as ThreadId),
  sourceEnvironmentId: row.sourceEnvironmentId as EnvironmentId,
});

const toAgentInstructions = (record: AgentInstructionsRecord | undefined): AgentInstructions =>
  record === undefined
    ? { content: "", replaceGlobal: false, updatedAt: null }
    : { content: record.content, replaceGlobal: record.replaceGlobal, updatedAt: record.updatedAt };

/** The later write wins; the greater environment id breaks a tie, so both machines keep one row. */
const agentInstructionsWin = (
  incoming: AgentInstructionsRecord,
  current: AgentInstructionsRecord,
): boolean =>
  incoming.updatedAt === current.updatedAt
    ? incoming.sourceEnvironmentId > current.sourceEnvironmentId
    : incoming.updatedAt > current.updatedAt;

const byName = (left: GlobalSkill, right: GlobalSkill) => {
  const byLowerName = left.name.toLowerCase().localeCompare(right.name.toLowerCase());
  return byLowerName === 0
    ? left.slug < right.slug
      ? -1
      : left.slug > right.slug
        ? 1
        : 0
    : byLowerName;
};

/** Later `updatedAt`, then higher `revision`, then greater environment id wins a merge. */
const compareVersion = (
  left: {
    readonly updatedAt: string;
    readonly revision: number;
    readonly sourceEnvironmentId: string;
  },
  right: {
    readonly updatedAt: string;
    readonly revision: number;
    readonly sourceEnvironmentId: string;
  },
) => {
  const leftTime = Date.parse(left.updatedAt);
  const rightTime = Date.parse(right.updatedAt);
  const at = Number.isFinite(leftTime) ? leftTime : 0;
  const bt = Number.isFinite(rightTime) ? rightTime : 0;
  if (at !== bt) return at < bt ? -1 : 1;
  if (left.revision !== right.revision) return left.revision < right.revision ? -1 : 1;
  return left.sourceEnvironmentId < right.sourceEnvironmentId
    ? -1
    : left.sourceEnvironmentId > right.sourceEnvironmentId
      ? 1
      : 0;
};

const stampOf = (
  skills: ReadonlyArray<GlobalSkillRecord>,
  usage: ReadonlyArray<GlobalSkillUsageRecord>,
) => {
  const text = JSON.stringify([
    [...skills]
      .sort((left, right) => (left.slug < right.slug ? -1 : left.slug > right.slug ? 1 : 0))
      .map((skill) => [
        skill.slug,
        skill.name,
        skill.description,
        skill.content,
        skill.enabled,
        skill.revision,
        skill.createdAt,
        skill.updatedAt,
        skill.createdByThreadId,
        skill.updatedByThreadId,
        skill.sourceEnvironmentId,
        skill.deletedAt,
      ]),
    [...usage]
      .sort((left, right) =>
        left.slug === right.slug
          ? left.environmentId < right.environmentId
            ? -1
            : left.environmentId > right.environmentId
              ? 1
              : 0
          : left.slug < right.slug
            ? -1
            : 1,
      )
      .map((row) => [row.slug, row.environmentId, row.useCount, row.lastUsedAt]),
  ]);
  return NodeCrypto.createHash("sha256").update(text).digest("hex");
};

const storeError = (operation: string) => (cause: unknown) =>
  new GlobalSkillError({
    code: "store",
    message: `Global skills store failed to ${operation}.`,
    cause,
  });

const notFound = (slug: string) =>
  new GlobalSkillError({ code: "not_found", message: `Global Skill "${slug}" not found.` });

const revisionConflict = (slug: string, currentRevision: number) =>
  new GlobalSkillError({
    code: "revision_conflict",
    message: `Global Skill "${slug}" changed (now revision ${currentRevision}). Read it again, then save with expectedRevision ${currentRevision}.`,
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;
  const writePermit = yield* Semaphore.make(1);
  // Subscribers re-read the list, so only the newest dirty signal matters.
  const changesPubSub = yield* PubSub.sliding<void>(1);

  const notifyChanged = PubSub.publish(changesPubSub, undefined).pipe(Effect.asVoid);

  const readRows = () =>
    sql<SkillRow>`
      SELECT ${sql.literal(SKILL_COLUMNS)},
             COALESCE(usage.use_count, 0) AS "useCount",
             usage.last_used_at AS "lastUsedAt"
      FROM global_skills AS gs
      LEFT JOIN (
        SELECT slug, SUM(use_count) AS use_count, MAX(last_used_at) AS last_used_at
        FROM global_skill_usage
        GROUP BY slug
      ) AS usage ON usage.slug = gs.slug
      WHERE gs.deleted_at IS NULL
    `.pipe(Effect.mapError(storeError("read")));

  const readRecordRows = () =>
    sql<SkillRecordRow>`
      SELECT slug, name, description, content, enabled, revision,
             created_at AS "createdAt", updated_at AS "updatedAt",
             created_by_thread_id AS "createdByThreadId",
             updated_by_thread_id AS "updatedByThreadId",
             source_environment_id AS "sourceEnvironmentId",
             deleted_at AS "deletedAt"
      FROM global_skills
    `.pipe(Effect.mapError(storeError("read")));

  const readUsageRows = () =>
    sql<UsageRecordRow>`
      SELECT slug, environment_id AS "environmentId", use_count AS "useCount",
             last_used_at AS "lastUsedAt"
      FROM global_skill_usage
    `.pipe(Effect.mapError(storeError("read")));

  const readAgentInstructionsRow = () =>
    sql<AgentInstructionsRow>`
      SELECT content, replace_global AS "replaceGlobal", updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId",
             source_environment_id AS "sourceEnvironmentId"
      FROM agent_instructions
      WHERE id = 1
    `.pipe(Effect.mapError(storeError("read")));

  const readBySlug = (slug: string) =>
    sql<SkillRow>`
      SELECT ${sql.literal(SKILL_COLUMNS)},
             COALESCE(usage.use_count, 0) AS "useCount",
             usage.last_used_at AS "lastUsedAt"
      FROM global_skills AS gs
      LEFT JOIN (
        SELECT slug, SUM(use_count) AS use_count, MAX(last_used_at) AS last_used_at
        FROM global_skill_usage
        GROUP BY slug
      ) AS usage ON usage.slug = gs.slug
      WHERE gs.deleted_at IS NULL AND gs.slug = ${slug}
    `.pipe(Effect.mapError(storeError("read")));

  const getFromRows = Effect.fnUntraced(function* (slug: string) {
    const row = (yield* readBySlug(slug))[0];
    if (row === undefined) return yield* notFound(slug);
    return toSkill(row);
  });

  const list: GlobalSkillServiceShape["list"] = Effect.fn("GlobalSkillService.list")(function* (
    input: { readonly includeDisabled?: boolean; readonly query?: string } = {},
  ) {
    const rows = yield* readRows();
    const query = input.query?.trim().toLowerCase() ?? "";
    return rows
      .map(toSkill)
      .filter((skill) => input.includeDisabled !== false || skill.enabled)
      .filter(
        (skill) =>
          query.length === 0 ||
          skill.slug.toLowerCase().includes(query) ||
          skill.name.toLowerCase().includes(query) ||
          skill.description.toLowerCase().includes(query),
      )
      .sort(byName);
  });

  const get: GlobalSkillServiceShape["get"] = (slug) =>
    getFromRows(slug).pipe(Effect.withSpan("GlobalSkillService.get"));

  const create: GlobalSkillServiceShape["create"] = Effect.fn("GlobalSkillService.create")(
    function* (input) {
      return yield* writePermit.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* sql<SkillRecordRow>`
            SELECT slug, name, description, content, enabled, revision,
                   created_at AS "createdAt", updated_at AS "updatedAt",
                   created_by_thread_id AS "createdByThreadId",
                   updated_by_thread_id AS "updatedByThreadId",
                   source_environment_id AS "sourceEnvironmentId",
                   deleted_at AS "deletedAt"
            FROM global_skills
            WHERE slug = ${input.slug}
          `.pipe(Effect.mapError(storeError("create")));
          const current = existing[0];
          if (current !== undefined && current.deletedAt === null) {
            return yield* new GlobalSkillError({
              code: "already_exists",
              message: `Global Skill "${input.slug}" already exists.`,
            });
          }
          const now = yield* nowIso;
          const revision = current === undefined ? 1 : current.revision + 1;
          const threadId = input.threadId ?? null;
          yield* sql`
            INSERT INTO global_skills
              (slug, name, description, content, enabled, revision, created_at, updated_at,
               created_by_thread_id, updated_by_thread_id, source_environment_id, deleted_at)
            VALUES
              (${input.slug}, ${input.name}, ${input.description ?? ""}, ${input.content},
               ${input.enabled === false ? 0 : 1}, ${revision}, ${now}, ${now}, ${threadId},
               ${threadId}, ${environmentId}, NULL)
            ON CONFLICT (slug) DO UPDATE SET
              name = excluded.name,
              description = excluded.description,
              content = excluded.content,
              enabled = excluded.enabled,
              revision = excluded.revision,
              created_at = excluded.created_at,
              updated_at = excluded.updated_at,
              created_by_thread_id = excluded.created_by_thread_id,
              updated_by_thread_id = excluded.updated_by_thread_id,
              source_environment_id = excluded.source_environment_id,
              deleted_at = NULL
          `.pipe(Effect.mapError(storeError("create")));
          const skill = yield* getFromRows(input.slug);
          return skill;
        }).pipe(
          sql.withTransaction,
          Effect.catchTags({ SqlError: (cause) => Effect.fail(storeError("create")(cause)) }),
          Effect.tap(() => notifyChanged),
        ),
      );
    },
  );

  const update: GlobalSkillServiceShape["update"] = Effect.fn("GlobalSkillService.update")(
    function* (input) {
      return yield* writePermit.withPermits(1)(
        Effect.gen(function* () {
          const current = (yield* readBySlug(input.slug))[0];
          if (current === undefined) return yield* notFound(input.slug);
          if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
            return yield* revisionConflict(input.slug, current.revision);
          }
          const now = yield* nowIso;
          yield* sql`
            UPDATE global_skills
            SET name = ${input.name ?? current.name},
                description = ${input.description ?? current.description},
                content = ${input.content ?? current.content},
                enabled = ${input.enabled === undefined ? current.enabled : input.enabled ? 1 : 0},
                revision = ${current.revision + 1},
                updated_at = ${now},
                updated_by_thread_id = ${input.threadId ?? null},
                source_environment_id = ${environmentId}
            WHERE slug = ${input.slug} AND deleted_at IS NULL
          `.pipe(Effect.mapError(storeError("update")));
          const skill = yield* getFromRows(input.slug);
          return skill;
        }).pipe(
          sql.withTransaction,
          Effect.catchTags({ SqlError: (cause) => Effect.fail(storeError("update")(cause)) }),
          Effect.tap(() => notifyChanged),
        ),
      );
    },
  );

  const remove: GlobalSkillServiceShape["remove"] = Effect.fn("GlobalSkillService.remove")(
    function* (input) {
      return yield* writePermit.withPermits(1)(
        Effect.gen(function* () {
          const current = (yield* readBySlug(input.slug))[0];
          if (current === undefined) return { slug: input.slug, deleted: false };
          if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
            return yield* revisionConflict(input.slug, current.revision);
          }
          const now = yield* nowIso;
          yield* sql`
            UPDATE global_skills
            SET name = '', description = '', content = '', revision = ${current.revision + 1},
                updated_at = ${now}, updated_by_thread_id = ${input.threadId ?? null},
                source_environment_id = ${environmentId}, deleted_at = ${now}
            WHERE slug = ${input.slug} AND deleted_at IS NULL
          `.pipe(Effect.mapError(storeError("delete")));
          yield* sql`
            DELETE FROM global_skill_usage WHERE slug = ${input.slug}
          `.pipe(Effect.mapError(storeError("delete")));
          return { slug: input.slug, deleted: true };
        }).pipe(
          sql.withTransaction,
          Effect.catchTags({ SqlError: (cause) => Effect.fail(storeError("delete")(cause)) }),
          Effect.tap((result) => (result.deleted ? notifyChanged : Effect.void)),
        ),
      );
    },
  );

  const recordUse: GlobalSkillServiceShape["recordUse"] = Effect.fn("GlobalSkillService.recordUse")(
    function* (slug) {
      return yield* writePermit.withPermits(1)(
        Effect.gen(function* () {
          const current = (yield* readBySlug(slug))[0];
          if (current === undefined) return yield* notFound(slug);
          if (current.enabled !== 1) {
            return yield* new GlobalSkillError({
              code: "disabled",
              message: `Global Skill "${slug}" is disabled. Enable it in Settings → Customization first.`,
            });
          }
          const now = yield* nowIso;
          yield* sql`
          INSERT INTO global_skill_usage (slug, environment_id, use_count, last_used_at)
          VALUES (${slug}, ${environmentId}, 1, ${now})
          ON CONFLICT (slug, environment_id) DO UPDATE SET
            use_count = global_skill_usage.use_count + 1,
            last_used_at = excluded.last_used_at
        `.pipe(Effect.mapError(storeError("record-use")));
          const skill = yield* getFromRows(slug);
          return skill;
        }).pipe(
          sql.withTransaction,
          Effect.catchTags({ SqlError: (cause) => Effect.fail(storeError("record-use")(cause)) }),
          Effect.tap(() => notifyChanged),
        ),
      );
    },
  );

  const listResult = () =>
    list().pipe(Effect.map((skills) => ({ skills: [...skills] }) satisfies GlobalSkillListResult));

  const subscribeList: GlobalSkillServiceShape["subscribeList"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading to buffer concurrent changes.
        const subscription = yield* PubSub.subscribe(changesPubSub);
        return Stream.concat(
          Stream.fromEffect(listResult()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => listResult())),
        );
      }),
    );

  const changes: GlobalSkillServiceShape["changes"] = Stream.unwrap(
    Effect.map(PubSub.subscribe(changesPubSub), (subscription) =>
      Stream.fromSubscription(subscription),
    ),
  );

  const agentInstructionsRecord: GlobalSkillServiceShape["agentInstructionsRecord"] = Effect.fn(
    "GlobalSkillService.agentInstructionsRecord",
  )(function* () {
    const row = (yield* readAgentInstructionsRow())[0];
    return row === undefined ? undefined : toAgentInstructionsRecord(row);
  });

  const agentInstructions: GlobalSkillServiceShape["agentInstructions"] = Effect.fn(
    "GlobalSkillService.agentInstructions",
  )(function* () {
    return toAgentInstructions(yield* agentInstructionsRecord());
  });

  const subscribeAgentInstructions: GlobalSkillServiceShape["subscribeAgentInstructions"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading to buffer concurrent changes.
        const subscription = yield* PubSub.subscribe(changesPubSub);
        return Stream.concat(
          Stream.fromEffect(agentInstructions()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => agentInstructions())),
        );
      }),
    );

  const snapshot: GlobalSkillServiceShape["snapshot"] = Effect.fn("GlobalSkillService.snapshot")(
    function* () {
      const skills = (yield* readRecordRows()).map(toRecord);
      const usage = (yield* readUsageRows()).map(toUsageRecord);
      return { stamp: stampOf(skills, usage), skills, usage };
    },
  );

  const upsertRecord = (record: GlobalSkillRecord) =>
    sql`
      INSERT INTO global_skills
        (slug, name, description, content, enabled, revision, created_at, updated_at,
         created_by_thread_id, updated_by_thread_id, source_environment_id, deleted_at)
      VALUES
        (${record.slug}, ${record.name}, ${record.description}, ${record.content},
         ${record.enabled ? 1 : 0}, ${record.revision}, ${record.createdAt}, ${record.updatedAt},
         ${record.createdByThreadId}, ${record.updatedByThreadId}, ${record.sourceEnvironmentId},
         ${record.deletedAt})
      ON CONFLICT (slug) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        content = excluded.content,
        enabled = excluded.enabled,
        revision = excluded.revision,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        created_by_thread_id = excluded.created_by_thread_id,
        updated_by_thread_id = excluded.updated_by_thread_id,
        source_environment_id = excluded.source_environment_id,
        deleted_at = excluded.deleted_at
    `;

  const merge: GlobalSkillServiceShape["merge"] = Effect.fn("GlobalSkillService.merge")(
    function* (input) {
      return yield* writePermit.withPermits(1)(
        Effect.gen(function* () {
          const existing = new Map(
            (yield* readRecordRows()).map((row) => [row.slug, toRecord(row)] as const),
          );
          let changed = false;
          for (const record of input.skills) {
            if (!isGlobalSkillSlug(record.slug)) continue;
            const current = existing.get(record.slug);
            if (current !== undefined && compareVersion(record, current) <= 0) continue;
            yield* upsertRecord(record).pipe(Effect.mapError(storeError("merge")));
            existing.set(record.slug, record);
            changed = true;
          }

          // A merged tombstone retires the usage this machine kept for the skill.
          const removedUsage = yield* sql<{ readonly slug: string }>`
            DELETE FROM global_skill_usage
            WHERE slug IN (SELECT slug FROM global_skills WHERE deleted_at IS NOT NULL)
            RETURNING slug
          `.pipe(Effect.mapError(storeError("merge")));
          if (removedUsage.length > 0) changed = true;

          const currentUsage = new Map(
            (yield* readUsageRows()).map(
              (row) => [`${row.slug}\u0000${row.environmentId}`, row] as const,
            ),
          );
          for (const row of input.usage) {
            if (!isGlobalSkillSlug(row.slug)) continue;
            const existingRecord = existing.get(row.slug);
            if (existingRecord !== undefined && existingRecord.deletedAt !== null) continue;
            const current = currentUsage.get(`${row.slug}\u0000${row.environmentId}`);
            if (
              current !== undefined &&
              current.useCount >= row.useCount &&
              current.lastUsedAt >= row.lastUsedAt
            ) {
              continue;
            }
            yield* sql`
              INSERT INTO global_skill_usage (slug, environment_id, use_count, last_used_at)
              VALUES (${row.slug}, ${row.environmentId}, ${row.useCount}, ${row.lastUsedAt})
              ON CONFLICT (slug, environment_id) DO UPDATE SET
                use_count = MAX(global_skill_usage.use_count, excluded.use_count),
                last_used_at = MAX(global_skill_usage.last_used_at, excluded.last_used_at)
            `.pipe(Effect.mapError(storeError("merge")));
            currentUsage.set(`${row.slug}\u0000${row.environmentId}`, {
              slug: row.slug,
              environmentId: row.environmentId,
              useCount: Math.max(current?.useCount ?? 0, row.useCount),
              lastUsedAt:
                current === undefined || row.lastUsedAt > current.lastUsedAt
                  ? row.lastUsedAt
                  : current.lastUsedAt,
            });
            changed = true;
          }

          return { changed };
        }).pipe(
          sql.withTransaction,
          Effect.catchTags({ SqlError: (cause) => Effect.fail(storeError("merge")(cause)) }),
          Effect.tap((result) => (result.changed ? notifyChanged : Effect.void)),
        ),
      );
    },
  );

  const upsertAgentInstructions = (record: AgentInstructionsRecord) =>
    sql`
      INSERT INTO agent_instructions
        (id, content, replace_global, updated_at, updated_by_thread_id, source_environment_id)
      VALUES
        (1, ${record.content}, ${record.replaceGlobal ? 1 : 0}, ${record.updatedAt},
         ${record.updatedByThreadId}, ${record.sourceEnvironmentId})
      ON CONFLICT (id) DO UPDATE SET
        content = excluded.content,
        replace_global = excluded.replace_global,
        updated_at = excluded.updated_at,
        updated_by_thread_id = excluded.updated_by_thread_id,
        source_environment_id = excluded.source_environment_id
    `;

  const updateAgentInstructions: GlobalSkillServiceShape["updateAgentInstructions"] = Effect.fn(
    "GlobalSkillService.updateAgentInstructions",
  )(function* (input) {
    return yield* writePermit.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* nowIso;
        yield* sql`
          INSERT INTO agent_instructions
            (id, content, replace_global, updated_at, updated_by_thread_id, source_environment_id)
          VALUES
            (1, ${input.content}, ${input.replaceGlobal ? 1 : 0}, ${now}, ${input.threadId ?? null},
             ${environmentId})
          ON CONFLICT (id) DO UPDATE SET
            content = excluded.content,
            replace_global = excluded.replace_global,
            updated_at = excluded.updated_at,
            updated_by_thread_id = excluded.updated_by_thread_id,
            source_environment_id = excluded.source_environment_id
        `.pipe(Effect.mapError(storeError("update")));
        return toAgentInstructions(yield* agentInstructionsRecord());
      }).pipe(
        sql.withTransaction,
        Effect.catchTags({ SqlError: (cause) => Effect.fail(storeError("update")(cause)) }),
        Effect.tap(() => notifyChanged),
      ),
    );
  });

  const mergeAgentInstructions: GlobalSkillServiceShape["mergeAgentInstructions"] = Effect.fn(
    "GlobalSkillService.mergeAgentInstructions",
  )(function* (record) {
    return yield* writePermit.withPermits(1)(
      Effect.gen(function* () {
        const currentRow = (yield* readAgentInstructionsRow())[0];
        if (
          currentRow !== undefined &&
          !agentInstructionsWin(record, toAgentInstructionsRecord(currentRow))
        ) {
          return { changed: false };
        }
        yield* upsertAgentInstructions(record).pipe(Effect.mapError(storeError("merge")));
        return { changed: true };
      }).pipe(
        sql.withTransaction,
        Effect.catchTags({ SqlError: (cause) => Effect.fail(storeError("merge")(cause)) }),
        Effect.tap((result) => (result.changed ? notifyChanged : Effect.void)),
      ),
    );
  });

  return {
    list,
    get,
    create,
    update,
    remove,
    recordUse,
    subscribeList,
    changes,
    snapshot,
    merge,
    agentInstructions,
    updateAgentInstructions,
    subscribeAgentInstructions,
    agentInstructionsRecord,
    mergeAgentInstructions,
  } satisfies GlobalSkillServiceShape;
});

export const layer = Layer.effect(GlobalSkillService, make);
