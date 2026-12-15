// oxlint-disable effecttsgo/node-builtin-import -- The encoder verifies the bundled model bytes with Node's synchronous sha256.
import * as NodeCrypto from "node:crypto";

// Model: mini-semantic-search 0.3.0 (MIT, ShakirasHips); bundled potion-base-8M by MinishLab (MIT), repacked at 2 bits.
const MODEL_SHA256 = "64467c23c78e6b2ad9eaa1704c3c786db60a49f1aa4cc19b743afc0b6bd35ee0";
const MODEL_BYTES = 2_169_608;
const DIMS = 256;
const INT8_BOUND = 127;

export const MODEL_ID = `mini-semantic-search@0.3.0/potion-base-8M-2bit-int8maxabs:sha256:${MODEL_SHA256}`;

export interface Encoder {
  readonly embed: (text: string) => Float32Array;
}

let encoderPromise: Promise<Encoder | null> | undefined;

export function loadEncoder(): Promise<Encoder | null> {
  encoderPromise ??= loadEncoderUncached();
  return encoderPromise;
}

// A missing, truncated or corrupt model yields null so callers fall back to lexical search without an error.
async function loadEncoderUncached(): Promise<Encoder | null> {
  try {
    const [{ StaticModel }, { loadModelBytes }] = await Promise.all([
      import("mini-semantic-search"),
      import("./modelBytes.ts"),
    ]);
    const bytes = await loadModelBytes();
    if (bytes.byteLength !== MODEL_BYTES) return null;
    if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== MODEL_SHA256) return null;
    const model = StaticModel.fromBytes(bytes);
    if (model.dims !== DIMS) return null;
    return {
      embed(text: string): Float32Array {
        try {
          // StaticModel.embed already returns a fresh unit vector (or zeros), so no renorm or copy is needed.
          const raw = model.embed(text);
          return raw.length === DIMS ? raw : new Float32Array(DIMS);
        } catch {
          return new Float32Array(DIMS);
        }
      },
    };
  } catch {
    return null;
  }
}

export function quantize(vector: Float32Array): Uint8Array {
  const out = new Uint8Array(DIMS);
  if (vector.length !== DIMS) return out;
  let maxAbs = 0;
  for (let i = 0; i < DIMS; i++) {
    const value = vector[i];
    if (value !== undefined && Number.isFinite(value)) {
      const abs = Math.abs(value);
      if (abs > maxAbs) maxAbs = abs;
    }
  }
  if (maxAbs === 0) return out;
  const scale = INT8_BOUND / maxAbs;
  for (let i = 0; i < DIMS; i++) {
    const value = vector[i];
    if (value === undefined || !Number.isFinite(value)) continue;
    const quantized = Math.min(INT8_BOUND, Math.max(-INT8_BOUND, Math.round(value * scale)));
    out[i] = quantized & 0xff;
  }
  return out;
}

// One query vector is scored against every document and never mutated after embedding, so cache its squared norm by identity.
const queryNormCache = new WeakMap<Float32Array, number>();

export function cosine(query: Float32Array, bytes: Uint8Array): number {
  if (query.length !== DIMS || bytes.byteLength !== DIMS) return 0;
  const cachedNorm = queryNormCache.get(query);
  let queryNorm = cachedNorm ?? 0;
  let dot = 0;
  let byteNorm = 0;
  for (let i = 0; i < DIMS; i++) {
    const value = query[i]!;
    const byte = bytes[i]!;
    const decoded = byte < 128 ? byte : byte - 256;
    dot += value * decoded;
    if (cachedNorm === undefined) queryNorm += value * value;
    byteNorm += decoded * decoded;
  }
  if (cachedNorm === undefined && queryNorm > 0 && Number.isFinite(queryNorm)) {
    queryNormCache.set(query, queryNorm);
  }
  if (queryNorm === 0 || byteNorm === 0) return 0;
  const result = dot / Math.sqrt(queryNorm * byteNorm);
  return Number.isFinite(result) ? result : 0;
}
