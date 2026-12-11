import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

const PAIRING_ATTEMPT_PEER_FAILURE_LIMIT = 5;
const PAIRING_ATTEMPT_PEER_FAILURE_WINDOW = Duration.minutes(10);
const PAIRING_ATTEMPT_PEER_LOCK_DURATION = Duration.minutes(15);
const PAIRING_ATTEMPT_GLOBAL_FAILURE_LIMIT = 20;
const PAIRING_ATTEMPT_GLOBAL_FAILURE_WINDOW = Duration.minutes(10);
const PAIRING_ATTEMPT_GLOBAL_LOCK_DURATION = Duration.minutes(5);
const PAIRING_ATTEMPT_MAX_PEERS = 1000;

export type PairingAttemptVerdict = "ok" | "peer-locked" | "global-locked";

interface PeerState {
  readonly failures: ReadonlyArray<number>;
  readonly lockedUntil: number | undefined;
}

interface LimiterState {
  readonly peers: ReadonlyMap<string, PeerState>;
  readonly globalFailures: ReadonlyArray<number>;
  readonly globalLockedUntil: number | undefined;
}

const withinWindow = (failures: ReadonlyArray<number>, now: number, windowMs: number) =>
  failures.filter((failure) => failure >= now - windowMs);

export class PairingAttemptLimiter extends Context.Service<
  PairingAttemptLimiter,
  {
    readonly check: (peerAddress: string) => Effect.Effect<PairingAttemptVerdict>;
    readonly recordFailure: (peerAddress: string) => Effect.Effect<void>;
    readonly recordSuccess: (peerAddress: string) => Effect.Effect<void>;
  }
>()("kcode/auth/PairingAttemptLimiter") {}

/** @public */
export const make = Effect.gen(function* () {
  const stateRef = yield* Ref.make<LimiterState>({
    peers: new Map(),
    globalFailures: [],
    globalLockedUntil: undefined,
  });

  const check: PairingAttemptLimiter["Service"]["check"] = Effect.fn("PairingAttemptLimiter.check")(
    function* (peerAddress) {
      const now = (yield* DateTime.now).epochMilliseconds;
      const state = yield* Ref.get(stateRef);
      if (state.globalLockedUntil !== undefined && state.globalLockedUntil > now) {
        return "global-locked" as const;
      }
      const peer = state.peers.get(peerAddress);
      if (peer?.lockedUntil !== undefined && peer.lockedUntil > now) {
        return "peer-locked" as const;
      }
      return "ok" as const;
    },
  );

  const recordFailure: PairingAttemptLimiter["Service"]["recordFailure"] = Effect.fn(
    "PairingAttemptLimiter.recordFailure",
  )(function* (peerAddress) {
    const now = (yield* DateTime.now).epochMilliseconds;
    yield* Ref.update(stateRef, (state) => {
      const peerWindowMs = Duration.toMillis(PAIRING_ATTEMPT_PEER_FAILURE_WINDOW);
      const globalWindowMs = Duration.toMillis(PAIRING_ATTEMPT_GLOBAL_FAILURE_WINDOW);
      const peers = new Map(state.peers);
      const existing = peers.get(peerAddress);
      if (existing !== undefined) peers.delete(peerAddress);
      if (existing === undefined) {
        while (peers.size >= PAIRING_ATTEMPT_MAX_PEERS) {
          const oldest = peers.keys().next().value;
          if (oldest === undefined) break;
          peers.delete(oldest);
        }
      }
      const failures = [...withinWindow(existing?.failures ?? [], now, peerWindowMs), now];
      const peer: PeerState = {
        failures,
        lockedUntil:
          failures.length >= PAIRING_ATTEMPT_PEER_FAILURE_LIMIT
            ? now + Duration.toMillis(PAIRING_ATTEMPT_PEER_LOCK_DURATION)
            : existing?.lockedUntil,
      };
      peers.set(peerAddress, peer);

      const globalFailures = [...withinWindow(state.globalFailures, now, globalWindowMs), now];
      return {
        peers,
        globalFailures,
        globalLockedUntil:
          globalFailures.length >= PAIRING_ATTEMPT_GLOBAL_FAILURE_LIMIT
            ? now + Duration.toMillis(PAIRING_ATTEMPT_GLOBAL_LOCK_DURATION)
            : state.globalLockedUntil,
      } satisfies LimiterState;
    });
  });

  const recordSuccess: PairingAttemptLimiter["Service"]["recordSuccess"] = Effect.fn(
    "PairingAttemptLimiter.recordSuccess",
  )(function* (peerAddress) {
    yield* Ref.update(stateRef, (state) => {
      const existing = state.peers.get(peerAddress);
      if (existing === undefined) return state;
      const peers = new Map(state.peers);
      if (existing.lockedUntil === undefined) {
        peers.delete(peerAddress);
      } else {
        peers.set(peerAddress, { failures: [], lockedUntil: existing.lockedUntil });
      }
      return { ...state, peers } satisfies LimiterState;
    });
  });

  return PairingAttemptLimiter.of({ check, recordFailure, recordSuccess });
});

export const layer = Layer.effect(PairingAttemptLimiter, make);
