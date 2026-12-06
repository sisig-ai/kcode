import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";

/** Hashes an identifier so a push payload never carries the raw value. */
export const hashUserId = (value: string): string =>
  Hex.encode(sha256(new TextEncoder().encode(value)));
