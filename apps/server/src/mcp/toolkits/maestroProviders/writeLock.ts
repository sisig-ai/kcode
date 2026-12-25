import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

const providerWriteLock = Semaphore.makeUnsafe(1);

export const withProviderWriteLock = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => providerWriteLock.withPermits(1)(effect);
