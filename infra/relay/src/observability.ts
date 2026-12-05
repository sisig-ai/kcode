import * as Effect from "effect/Effect";

/**
 * Stamps span attributes on the current span and on everything the effect
 * records inside it. Purely local: the relay keeps its spans in process for
 * logs, and nothing here exports them off the worker.
 */
export const withSpanAttributes =
  (attributes: Record<string, unknown>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.annotateCurrentSpan(attributes).pipe(
      Effect.andThen(effect.pipe(Effect.annotateSpans(attributes))),
    );
