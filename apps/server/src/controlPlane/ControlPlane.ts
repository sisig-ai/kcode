/**
 * The ownership lease for shared coordinated state: one linked machine may write a scope, fenced by
 * a rising `epoch`. A move needs a durable handshake (drain, seal, commit) that survives a restart
 * on either side, and epoch rows are the trail `breakGlass` and `observe` use when two machines
 * disagree about who owns the scope.
 */
import {
  type ControlPlaneEpoch,
  ControlPlaneError,
  type ControlPlaneLease,
  type ControlPlaneLeaseState,
  type ControlPlaneScopeId,
  type EnvironmentId,
  compareLeases,
  suiteIdOfScope,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

/** Shared gate holders take 1 permit; an exclusive holder takes every permit, so it waits them out. */
const GATE_PERMITS = 1_000;

export class ControlPlane extends Context.Service<
  ControlPlane,
  {
    /** Leases every local Suite that has none yet; returns how many it adopted. */
    readonly adoptLocalSuites: Effect.Effect<number>;
    readonly get: (scopeId: ControlPlaneScopeId) => Effect.Effect<Option.Option<ControlPlaneLease>>;
    readonly list: Effect.Effect<ReadonlyArray<ControlPlaneLease>>;
    readonly epochs: (
      scopeId: ControlPlaneScopeId,
    ) => Effect.Effect<ReadonlyArray<ControlPlaneEpoch>>;
    /** Every machine that ever owned the scope, newest first, always including this one. */
    readonly addressesOf: (
      scopeId: ControlPlaneScopeId,
    ) => Effect.Effect<ReadonlyArray<EnvironmentId>>;
    readonly isOwnedHere: (scopeId: ControlPlaneScopeId) => Effect.Effect<boolean>;
    readonly assertWritable: (
      scopeId: ControlPlaneScopeId,
    ) => Effect.Effect<void, ControlPlaneError>;
    readonly ensureLease: (scopeId: ControlPlaneScopeId) => Effect.Effect<void>;
    readonly beginDrain: (input: {
      readonly scopeId: ControlPlaneScopeId;
      readonly transferId: string;
      readonly peerEnvironmentId: EnvironmentId;
      readonly expectEpoch: number;
    }) => Effect.Effect<void, ControlPlaneError>;
    readonly touchTransfer: (
      scopeId: ControlPlaneScopeId,
      transferId: string,
    ) => Effect.Effect<void, ControlPlaneError>;
    readonly seal: (
      scopeId: ControlPlaneScopeId,
      transferId: string,
    ) => Effect.Effect<void, ControlPlaneError>;
    readonly abort: (
      scopeId: ControlPlaneScopeId,
      transferId: string,
    ) => Effect.Effect<void, ControlPlaneError>;
    readonly commitOut: (input: {
      readonly scopeId: ControlPlaneScopeId;
      readonly transferId: string;
      readonly newEpoch: number;
      readonly newOwnerEnvironmentId: EnvironmentId;
    }) => Effect.Effect<void, ControlPlaneError>;
    readonly installStandby: (input: {
      readonly scopeId: ControlPlaneScopeId;
      readonly epoch: number;
      readonly ownerEnvironmentId: EnvironmentId;
    }) => Effect.Effect<void, ControlPlaneError>;
    readonly activate: (input: {
      readonly scopeId: ControlPlaneScopeId;
      readonly epoch: number;
      readonly previousOwnerEnvironmentId: EnvironmentId;
    }) => Effect.Effect<ControlPlaneLease, ControlPlaneError>;
    /**
     * The human-only escape hatch: take the scope back at an epoch above every claim. `floorEpoch`
     * is the highest claim this machine heard from a peer, which only the caller can ask for.
     */
    readonly breakGlass: (
      scopeId: ControlPlaneScopeId,
      floorEpoch?: number,
    ) => Effect.Effect<ControlPlaneLease>;
    readonly observe: (input: {
      readonly scopeId: ControlPlaneScopeId;
      readonly epoch: number;
      readonly ownerEnvironmentId: EnvironmentId;
      readonly state: ControlPlaneLeaseState;
      /** True when the peer's claim already stands, so an equal epoch goes to it, not to us. */
      readonly force?: boolean;
    }) => Effect.Effect<{ readonly steppedDown: boolean }>;
    readonly readCursor: (
      memberEnvironmentId: EnvironmentId,
      addresseeEnvironmentId: EnvironmentId,
    ) => Effect.Effect<number>;
    readonly writeCursor: (
      memberEnvironmentId: EnvironmentId,
      addresseeEnvironmentId: EnvironmentId,
      lastId: number,
    ) => Effect.Effect<void>;
    readonly withGate: (
      scopeId: ControlPlaneScopeId,
      mode: "shared" | "exclusive",
    ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    readonly changes: Stream.Stream<void>;
  }
>()("kcode/controlPlane/ControlPlane") {}

interface LeaseRow {
  readonly scopeId: string;
  readonly epoch: number;
  readonly ownerEnvironmentId: string;
  readonly state: string;
  readonly transferId: string | null;
  readonly transferPeerEnvironmentId: string | null;
  readonly updatedAt: string;
}

interface EpochRow {
  readonly scopeId: string;
  readonly epoch: number;
  readonly ownerEnvironmentId: string;
  readonly forced: number;
  readonly startedAt: string;
}

const LEASE_COLUMNS = `
  scope_id AS "scopeId", epoch, owner_environment_id AS "ownerEnvironmentId", state,
  transfer_id AS "transferId", transfer_peer_environment_id AS "transferPeerEnvironmentId",
  updated_at AS "updatedAt"
`;

const toLease = (row: LeaseRow): ControlPlaneLease => ({
  scopeId: row.scopeId as ControlPlaneScopeId,
  epoch: row.epoch,
  ownerEnvironmentId: row.ownerEnvironmentId as EnvironmentId,
  state: row.state as ControlPlaneLeaseState,
  transferId: row.transferId,
  transferPeerEnvironmentId: row.transferPeerEnvironmentId as EnvironmentId | null,
  updatedAt: row.updatedAt,
});

const toEpoch = (row: EpochRow): ControlPlaneEpoch => ({
  scopeId: row.scopeId as ControlPlaneScopeId,
  epoch: row.epoch,
  ownerEnvironmentId: row.ownerEnvironmentId as EnvironmentId,
  forced: row.forced === 1,
  startedAt: row.startedAt,
});

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/**
 * A Suite this machine holds no lease row for reads as adopted here: `adoptLocalSuites` writes the
 * row at boot and Suite create writes it with the Suite, so a read never has to write one.
 */
export const adoptedLease = (
  scopeId: ControlPlaneScopeId,
  ownerEnvironmentId: EnvironmentId,
  at: string,
): ControlPlaneLease => ({
  scopeId,
  epoch: 1,
  ownerEnvironmentId,
  state: "active",
  transferId: null,
  transferPeerEnvironmentId: null,
  updatedAt: at,
});

/**
 * A local store failure is not a lease conflict, so it must not arrive as one of the protocol
 * reasons a caller knows how to retry: it kills the fiber and rolls the transaction back instead.
 */
const store = <A>(effect: Effect.Effect<A, SqlError.SqlError>): Effect.Effect<A, never> =>
  Effect.orDie(effect);

const storeOrFail = <A>(
  effect: Effect.Effect<A, SqlError.SqlError | ControlPlaneError>,
): Effect.Effect<A, ControlPlaneError> =>
  effect.pipe(Effect.catchTags({ SqlError: (cause) => Effect.die(cause) }));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const here = yield* environment.getEnvironmentId;
  // Subscribers re-read the lease, so only the newest dirty signal matters.
  const changesPubSub = yield* PubSub.sliding<void>(1);
  const gates = yield* Ref.make(new Map<string, Semaphore.Semaphore>());

  const notifyChanged = PubSub.publish(changesPubSub, undefined).pipe(Effect.asVoid);

  const readLeaseRows = (scopeId: string) =>
    store(sql<LeaseRow>`
      SELECT ${sql.literal(LEASE_COLUMNS)}
      FROM control_plane_leases
      WHERE scope_id = ${scopeId}
    `);

  const leaseRow = (scopeId: string) =>
    Effect.map(readLeaseRows(scopeId), (rows) => rows[0] as LeaseRow | undefined);

  const insertEpochRow = (
    scopeId: string,
    epoch: number,
    ownerEnvironmentId: string,
    forced: boolean,
    at: string,
  ) =>
    store(sql`
      INSERT OR IGNORE INTO control_plane_epochs
        (scope_id, epoch, owner_environment_id, forced, started_at)
      VALUES (${scopeId}, ${epoch}, ${ownerEnvironmentId}, ${forced ? 1 : 0}, ${at})
    `);

  const upsertLease = (input: {
    readonly scopeId: string;
    readonly epoch: number;
    readonly ownerEnvironmentId: string;
    readonly state: ControlPlaneLeaseState;
    readonly at: string;
  }) =>
    store(sql`
      INSERT INTO control_plane_leases
        (scope_id, epoch, owner_environment_id, state, transfer_id,
         transfer_peer_environment_id, transfer_contact_at, updated_at)
      VALUES (${input.scopeId}, ${input.epoch}, ${input.ownerEnvironmentId}, ${input.state},
              NULL, NULL, NULL, ${input.at})
      ON CONFLICT (scope_id) DO UPDATE SET
        epoch = excluded.epoch,
        owner_environment_id = excluded.owner_environment_id,
        state = excluded.state,
        transfer_id = NULL,
        transfer_peer_environment_id = NULL,
        transfer_contact_at = NULL,
        updated_at = excluded.updated_at
    `);

  const adoptLocalSuites = Effect.gen(function* () {
    const now = yield* nowIso;
    const adopted = yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const inserted = yield* sql<{ readonly scopeId: string }>`
            INSERT INTO control_plane_leases
              (scope_id, epoch, owner_environment_id, state, updated_at)
            SELECT 'suite:' || suite_id, 1, ${here}, 'active', ${now}
            FROM suites
            WHERE NOT EXISTS (
              SELECT 1 FROM control_plane_leases AS lease
              WHERE lease.scope_id = 'suite:' || suites.suite_id
            )
            RETURNING scope_id AS "scopeId"
          `;
          const suiteIds = inserted.flatMap((row) => {
            const suiteId = suiteIdOfScope(row.scopeId);
            return suiteId === null ? [] : [suiteId];
          });
          for (const scopeId of inserted) {
            yield* insertEpochRow(scopeId.scopeId, 1, here, false, now);
          }
          if (suiteIds.length > 0) {
            // A commitment or decision born before this machine knew its own id now has one.
            yield* sql`
              UPDATE suite_commitments SET thread_environment_id = ${here}
              WHERE thread_environment_id IS NULL AND suite_id IN ${sql.in(suiteIds)}
            `;
            yield* sql`
              UPDATE suite_needs_you SET thread_environment_id = ${here}
              WHERE thread_environment_id IS NULL AND suite_id IN ${sql.in(suiteIds)}
            `;
          }
          return suiteIds.length;
        }),
      ),
    );
    if (adopted > 0) yield* notifyChanged;
    return adopted;
  }).pipe(Effect.withSpan("ControlPlane.adoptLocalSuites"));

  const get: ControlPlane["Service"]["get"] = Effect.fn("ControlPlane.get")(function* (scopeId) {
    const row = yield* leaseRow(scopeId);
    return Option.fromUndefinedOr(row).pipe(Option.map(toLease));
  });

  const list: ControlPlane["Service"]["list"] = Effect.gen(function* () {
    const rows = yield* store(sql<LeaseRow>`
      SELECT ${sql.literal(LEASE_COLUMNS)}
      FROM control_plane_leases
      ORDER BY scope_id
    `);
    return rows.map(toLease);
  }).pipe(Effect.withSpan("ControlPlane.list"));

  const epochs: ControlPlane["Service"]["epochs"] = Effect.fn("ControlPlane.epochs")(
    function* (scopeId) {
      const rows = yield* store(sql<EpochRow>`
        SELECT scope_id AS "scopeId", epoch, owner_environment_id AS "ownerEnvironmentId",
               forced, started_at AS "startedAt"
        FROM control_plane_epochs
        WHERE scope_id = ${scopeId}
        ORDER BY epoch
      `);
      return rows.map(toEpoch);
    },
  );

  const addressesOf: ControlPlane["Service"]["addressesOf"] = Effect.fn("ControlPlane.addressesOf")(
    function* (scopeId) {
      const rows = yield* store(sql<{ readonly ownerEnvironmentId: string }>`
      SELECT owner_environment_id AS "ownerEnvironmentId", MAX(epoch) AS "newestEpoch"
      FROM control_plane_epochs
      WHERE scope_id = ${scopeId}
      GROUP BY owner_environment_id
      ORDER BY MAX(epoch) DESC
    `);
      const owners = rows.map((row) => row.ownerEnvironmentId as EnvironmentId);
      return owners.includes(here) ? owners : [...owners, here];
    },
  );

  const isOwnedHere: ControlPlane["Service"]["isOwnedHere"] = Effect.fn("ControlPlane.isOwnedHere")(
    function* (scopeId) {
      const row = yield* leaseRow(scopeId);
      // No row means an unadopted Suite: this machine is still the only one that has it.
      if (row === undefined) return true;
      return (
        row.ownerEnvironmentId === here && (row.state === "active" || row.state === "draining")
      );
    },
  );

  const assertWritable: ControlPlane["Service"]["assertWritable"] = Effect.fn(
    "ControlPlane.assertWritable",
  )(function* (scopeId) {
    const row = yield* leaseRow(scopeId);
    if (row === undefined) return;
    if (row.ownerEnvironmentId === here && (row.state === "active" || row.state === "draining")) {
      return;
    }
    return yield* new ControlPlaneError({
      reason: "not_owner",
      message: `"${scopeId}" is ${row.state} on ${row.ownerEnvironmentId}, so it is read-only here.`,
      scopeId,
      ownerEnvironmentId: row.ownerEnvironmentId as EnvironmentId,
    });
  });

  const ensureLease: ControlPlane["Service"]["ensureLease"] = Effect.fn("ControlPlane.ensureLease")(
    function* (scopeId) {
      const now = yield* nowIso;
      const inserted = yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly scopeId: string }>`
            INSERT OR IGNORE INTO control_plane_leases
              (scope_id, epoch, owner_environment_id, state, updated_at)
            VALUES (${scopeId}, 1, ${here}, 'active', ${now})
            RETURNING scope_id AS "scopeId"
          `;
            if (rows.length === 0) return false;
            yield* insertEpochRow(scopeId, 1, here, false, now);
            return true;
          }),
        ),
      );
      if (inserted) yield* notifyChanged;
    },
  );

  const beginDrain: ControlPlane["Service"]["beginDrain"] = Effect.fn("ControlPlane.beginDrain")(
    function* (input) {
      const now = yield* nowIso;
      const changed = yield* storeOrFail(
        sql.withTransaction(
          Effect.gen(function* () {
            const created = yield* sql<{ readonly scopeId: string }>`
              INSERT OR IGNORE INTO control_plane_leases
                (scope_id, epoch, owner_environment_id, state, updated_at)
              VALUES (${input.scopeId}, 1, ${here}, 'active', ${now})
              RETURNING scope_id AS "scopeId"
            `;
            if (created.length > 0) yield* insertEpochRow(input.scopeId, 1, here, false, now);
            const updated = yield* sql<{ readonly scopeId: string }>`
              UPDATE control_plane_leases
              SET state = 'draining',
                  transfer_id = ${input.transferId},
                  transfer_peer_environment_id = ${input.peerEnvironmentId},
                  transfer_contact_at = ${now},
                  updated_at = ${now}
              WHERE scope_id = ${input.scopeId}
                AND owner_environment_id = ${here}
                AND epoch = ${input.expectEpoch}
                AND state = 'active'
              RETURNING scope_id AS "scopeId"
            `;
            if (updated.length > 0) return true;
            const row = (yield* readLeaseRows(input.scopeId))[0];
            if (row === undefined) {
              return yield* new ControlPlaneError({
                reason: "not_owner",
                message: `"${input.scopeId}" has no lease on this machine.`,
                scopeId: input.scopeId,
                ownerEnvironmentId: here,
              });
            }
            if (row.state === "draining" || row.state === "sealed") {
              if (row.transferId === input.transferId) return false;
              return yield* new ControlPlaneError({
                reason: "move_in_progress",
                message: `"${input.scopeId}" is already ${row.state} for transfer ${row.transferId}.`,
                scopeId: input.scopeId,
                ownerEnvironmentId: here,
              });
            }
            if (row.ownerEnvironmentId !== here) {
              return yield* new ControlPlaneError({
                reason: "not_owner",
                message: `"${input.scopeId}" is ${row.state} on ${row.ownerEnvironmentId}.`,
                scopeId: input.scopeId,
                ownerEnvironmentId: row.ownerEnvironmentId as EnvironmentId,
              });
            }
            return yield* new ControlPlaneError({
              reason: "stale_epoch",
              message: `"${input.scopeId}" is at epoch ${row.epoch}, not ${input.expectEpoch}.`,
              scopeId: input.scopeId,
              ownerEnvironmentId: here,
            });
          }),
        ),
      );
      if (changed) yield* notifyChanged;
    },
  );

  const touchTransfer: ControlPlane["Service"]["touchTransfer"] = Effect.fn(
    "ControlPlane.touchTransfer",
  )(function* (scopeId, transferId) {
    const now = yield* nowIso;
    const updated = yield* store(sql<{ readonly scopeId: string }>`
      UPDATE control_plane_leases
      SET transfer_contact_at = ${now}, updated_at = ${now}
      WHERE scope_id = ${scopeId} AND transfer_id = ${transferId}
        AND state IN ('draining', 'sealed')
      RETURNING scope_id AS "scopeId"
    `);
    if (updated.length === 0) {
      return yield* new ControlPlaneError({
        reason: "unknown_transfer",
        message: `"${scopeId}" has no move in flight for transfer ${transferId}.`,
        scopeId,
      });
    }
  });

  const seal: ControlPlane["Service"]["seal"] = Effect.fn("ControlPlane.seal")(
    function* (scopeId, transferId) {
      const now = yield* nowIso;
      const changed = yield* storeOrFail(
        sql.withTransaction(
          Effect.gen(function* () {
            const updated = yield* sql<{ readonly scopeId: string }>`
              UPDATE control_plane_leases
              SET state = 'sealed', transfer_contact_at = ${now}, updated_at = ${now}
              WHERE scope_id = ${scopeId} AND transfer_id = ${transferId} AND state = 'draining'
              RETURNING scope_id AS "scopeId"
            `;
            if (updated.length > 0) return true;
            const row = (yield* readLeaseRows(scopeId))[0];
            if (row !== undefined && row.state === "sealed" && row.transferId === transferId) {
              return false;
            }
            return yield* new ControlPlaneError({
              reason: "unknown_transfer",
              message: `"${scopeId}" has no draining move for transfer ${transferId}.`,
              scopeId,
            });
          }),
        ),
      );
      if (changed) yield* notifyChanged;
    },
  );

  const abort: ControlPlane["Service"]["abort"] = Effect.fn("ControlPlane.abort")(
    function* (scopeId, transferId) {
      const now = yield* nowIso;
      const changed = yield* storeOrFail(
        sql.withTransaction(
          Effect.gen(function* () {
            const updated = yield* sql<{ readonly scopeId: string }>`
              UPDATE control_plane_leases
              SET state = 'active', transfer_id = NULL, transfer_peer_environment_id = NULL,
                  transfer_contact_at = NULL, updated_at = ${now}
              WHERE scope_id = ${scopeId} AND transfer_id = ${transferId}
                AND state IN ('draining', 'sealed')
              RETURNING scope_id AS "scopeId"
            `;
            if (updated.length > 0) return true;
            const row = (yield* readLeaseRows(scopeId))[0];
            if (row !== undefined && row.state === "active" && row.transferId === null)
              return false;
            if (row !== undefined && row.state === "standby") {
              // The move committed on the other side; this machine is no longer the owner.
              return yield* new ControlPlaneError({
                reason: "stale_epoch",
                message: `"${scopeId}" moved to ${row.ownerEnvironmentId} at epoch ${row.epoch}.`,
                scopeId,
                ownerEnvironmentId: row.ownerEnvironmentId as EnvironmentId,
              });
            }
            return yield* new ControlPlaneError({
              reason: "unknown_transfer",
              message: `"${scopeId}" has no move in flight for transfer ${transferId}.`,
              scopeId,
            });
          }),
        ),
      );
      if (changed) yield* notifyChanged;
    },
  );

  const commitOut: ControlPlane["Service"]["commitOut"] = Effect.fn("ControlPlane.commitOut")(
    function* (input) {
      const now = yield* nowIso;
      const changed = yield* storeOrFail(
        sql.withTransaction(
          Effect.gen(function* () {
            const updated = yield* sql<{ readonly scopeId: string }>`
              UPDATE control_plane_leases
              SET state = 'standby',
                  epoch = ${input.newEpoch},
                  owner_environment_id = ${input.newOwnerEnvironmentId},
                  transfer_id = NULL,
                  transfer_peer_environment_id = NULL,
                  transfer_contact_at = NULL,
                  updated_at = ${now}
              WHERE scope_id = ${input.scopeId} AND transfer_id = ${input.transferId}
                AND state = 'sealed'
              RETURNING scope_id AS "scopeId"
            `;
            if (updated.length > 0) {
              yield* insertEpochRow(
                input.scopeId,
                input.newEpoch,
                input.newOwnerEnvironmentId,
                false,
                now,
              );
              return true;
            }
            const row = (yield* readLeaseRows(input.scopeId))[0];
            if (
              row !== undefined &&
              row.state === "standby" &&
              row.epoch === input.newEpoch &&
              row.ownerEnvironmentId === input.newOwnerEnvironmentId
            ) {
              return false;
            }
            return yield* new ControlPlaneError({
              reason: "transfer_aborted",
              message: `"${input.scopeId}" is no longer sealed for transfer ${input.transferId}.`,
              scopeId: input.scopeId,
            });
          }),
        ),
      );
      if (changed) yield* notifyChanged;
    },
  );

  const installStandby: ControlPlane["Service"]["installStandby"] = Effect.fn(
    "ControlPlane.installStandby",
  )(function* (input) {
    const now = yield* nowIso;
    yield* storeOrFail(
      sql.withTransaction(
        Effect.gen(function* () {
          const local = (yield* readLeaseRows(input.scopeId))[0];
          // A move this machine accepted or started owns its lease until it ends, so a standby
          // install must not wipe the transfer out from under it.
          if (local !== undefined && local.transferId !== null) {
            return yield* new ControlPlaneError({
              reason: "move_in_progress",
              message: `"${input.scopeId}" has transfer ${local.transferId} in flight on this machine.`,
              scopeId: input.scopeId,
              ownerEnvironmentId: local.ownerEnvironmentId as EnvironmentId,
            });
          }
          // Whatever state the local copy is in, a newer claim must not be replaced by an older one.
          if (local !== undefined && compareLeases(local, input) > 0) {
            return yield* new ControlPlaneError({
              reason: "stale_epoch",
              message: `"${input.scopeId}" is at epoch ${local.epoch} on this machine.`,
              scopeId: input.scopeId,
              ownerEnvironmentId: local.ownerEnvironmentId as EnvironmentId,
            });
          }
          yield* upsertLease({
            scopeId: input.scopeId,
            epoch: input.epoch,
            ownerEnvironmentId: input.ownerEnvironmentId,
            state: "standby",
            at: now,
          });
          yield* insertEpochRow(input.scopeId, input.epoch, input.ownerEnvironmentId, false, now);
        }),
      ),
    );
    yield* notifyChanged;
  });

  const activate: ControlPlane["Service"]["activate"] = Effect.fn("ControlPlane.activate")(
    function* (input) {
      const now = yield* nowIso;
      const lease = yield* storeOrFail(
        sql.withTransaction(
          Effect.gen(function* () {
            const local = (yield* readLeaseRows(input.scopeId))[0];
            // Taking a scope over is a compare-and-set too: an older transfer must not win, and a
            // retry of this machine's own activation compares equal.
            if (
              local !== undefined &&
              compareLeases(local, { epoch: input.epoch, ownerEnvironmentId: here }) > 0
            ) {
              return yield* new ControlPlaneError({
                reason: "stale_epoch",
                message: `"${input.scopeId}" is at epoch ${local.epoch} on this machine.`,
                scopeId: input.scopeId,
                ownerEnvironmentId: local.ownerEnvironmentId as EnvironmentId,
              });
            }
            yield* upsertLease({
              scopeId: input.scopeId,
              epoch: input.epoch,
              ownerEnvironmentId: here,
              state: "active",
              at: now,
            });
            yield* insertEpochRow(input.scopeId, input.epoch, here, false, now);
            if (input.epoch > 1) {
              // The machine we took over from still owned the epoch before this one.
              yield* insertEpochRow(
                input.scopeId,
                input.epoch - 1,
                input.previousOwnerEnvironmentId,
                false,
                now,
              );
            }
            return (yield* readLeaseRows(input.scopeId))[0] as LeaseRow;
          }),
        ),
      );
      yield* notifyChanged;
      return toLease(lease);
    },
  );

  const breakGlass: ControlPlane["Service"]["breakGlass"] = Effect.fn("ControlPlane.breakGlass")(
    function* (scopeId, floorEpoch = 0) {
      const now = yield* nowIso;
      const lease = yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            // Above the lease, every recorded claim, and any claim a peer just told us about, so no
            // in-flight move can win after it and no reachable owner ties with it.
            const [next] = yield* sql<{ readonly newEpoch: number }>`
              SELECT MAX(
                COALESCE((SELECT epoch FROM control_plane_leases WHERE scope_id = ${scopeId}), 0),
                COALESCE((SELECT MAX(epoch) FROM control_plane_epochs WHERE scope_id = ${scopeId}), 0),
                ${floorEpoch}
              ) + 1 AS "newEpoch"
            `;
            const newEpoch = next?.newEpoch ?? 1;
            yield* upsertLease({
              scopeId,
              epoch: newEpoch,
              ownerEnvironmentId: here,
              state: "active",
              at: now,
            });
            yield* insertEpochRow(scopeId, newEpoch, here, true, now);
            return (yield* readLeaseRows(scopeId))[0] as LeaseRow;
          }),
        ),
      );
      yield* notifyChanged;
      return toLease(lease);
    },
  );

  const observe: ControlPlane["Service"]["observe"] = Effect.fn("ControlPlane.observe")(
    function* (input) {
      if (input.ownerEnvironmentId === here) return { steppedDown: false };
      // A standby claim is not an ownership claim, so it can never demote this machine.
      if (input.state === "standby") return { steppedDown: false };
      const now = yield* nowIso;
      const steppedDown = yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            const local = (yield* readLeaseRows(input.scopeId))[0];
            // An equal epoch is a tie: the machine already claiming it wins unless the caller says
            // the peer's claim stands, and an older claim never replaces a newer one either way.
            const tieGoesToPeer = input.force === true && local?.epoch === input.epoch;
            if (!tieGoesToPeer && local !== undefined && compareLeases(input, local) <= 0) {
              return false;
            }
            yield* upsertLease({
              scopeId: input.scopeId,
              epoch: input.epoch,
              ownerEnvironmentId: input.ownerEnvironmentId,
              state: "standby",
              at: now,
            });
            yield* insertEpochRow(input.scopeId, input.epoch, input.ownerEnvironmentId, false, now);
            return true;
          }),
        ),
      );
      if (steppedDown) yield* notifyChanged;
      return { steppedDown };
    },
  );

  const readCursor: ControlPlane["Service"]["readCursor"] = Effect.fn("ControlPlane.readCursor")(
    function* (memberEnvironmentId, addresseeEnvironmentId) {
      const rows = yield* store(sql<{ readonly lastId: number }>`
      SELECT last_id AS "lastId"
      FROM coordinator_report_cursors
      WHERE member_environment_id = ${memberEnvironmentId}
        AND addressee_environment_id = ${addresseeEnvironmentId}
    `);
      return rows[0]?.lastId ?? 0;
    },
  );

  const writeCursor: ControlPlane["Service"]["writeCursor"] = Effect.fn("ControlPlane.writeCursor")(
    function* (memberEnvironmentId, addresseeEnvironmentId, lastId) {
      yield* store(sql`
      INSERT INTO coordinator_report_cursors
        (member_environment_id, addressee_environment_id, last_id)
      VALUES (${memberEnvironmentId}, ${addresseeEnvironmentId}, ${lastId})
      ON CONFLICT (member_environment_id, addressee_environment_id) DO UPDATE SET
        last_id = MAX(coordinator_report_cursors.last_id, excluded.last_id)
    `);
    },
  );

  const gateOf = (scopeId: string) =>
    Ref.modify(gates, (current) => {
      const existing = current.get(scopeId);
      if (existing !== undefined) return [existing, current] as const;
      const created = Semaphore.makeUnsafe(GATE_PERMITS);
      return [created, new Map(current).set(scopeId, created)] as const;
    });

  const withGate: ControlPlane["Service"]["withGate"] = (scopeId, mode) => (effect) =>
    Effect.flatMap(gateOf(scopeId), (gate) =>
      gate.withPermits(mode === "shared" ? 1 : GATE_PERMITS)(effect),
    );

  const changes: Stream.Stream<void> = Stream.unwrap(
    Effect.map(PubSub.subscribe(changesPubSub), (subscription) =>
      Stream.fromSubscription(subscription),
    ),
  );

  yield* adoptLocalSuites;

  return {
    adoptLocalSuites,
    get,
    list,
    epochs,
    addressesOf,
    isOwnedHere,
    assertWritable,
    ensureLease,
    beginDrain,
    touchTransfer,
    seal,
    abort,
    commitOut,
    installStandby,
    activate,
    breakGlass,
    observe,
    readCursor,
    writeCursor,
    withGate,
    changes,
  } satisfies ControlPlane["Service"];
});

export const layer = Layer.effect(ControlPlane, make);
