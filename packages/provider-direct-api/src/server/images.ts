// oxlint-disable-next-line effecttsgo/node-builtin-import -- tool images need a synchronous content hash for their stable key.
import * as NodeCrypto from "node:crypto";
import {
  ChatAttachmentId,
  type ChatImageAttachment,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@kcode/contracts";
import { imageMimeTypeFromBytes } from "@kcode/shared/image";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderHost from "@kcode/provider-core/server/ProviderHost";
import type { ImageData, ImageRef, TranscriptEntry } from "./types.ts";

const MAX_REQUEST_IMAGES = 50;
const MAX_REQUEST_IMAGE_BYTES = 7 * 1024 * 1024;
const MAX_TOOL_IMAGE_BYTES = 64 * 1024 * 1024;
const ATTACHMENT_KEY_PREFIX = "attachment:";

export interface ImageStore {
  /** Undefined when the attachment is missing, unsupported or too large. */
  readonly fromAttachment: (attachment: ChatImageAttachment) => Effect.Effect<ImageRef | undefined>;
  readonly save: (image: ImageData, name: string) => ImageRef | undefined;
  /** Newest images first within the limits; what does not fit is left out of the map. */
  readonly resolve: (
    entries: ReadonlyArray<TranscriptEntry>,
  ) => Effect.Effect<ReadonlyMap<string, ImageData>>;
}

interface ResolvedImage {
  readonly data: ImageData;
  readonly sizeBytes: number;
}

const decodeAttachmentId = Schema.decodeUnknownOption(ChatAttachmentId);

const imageFromBytes = (bytes: Uint8Array): ResolvedImage | undefined => {
  const sizeBytes = bytes.byteLength;
  if (sizeBytes === 0 || sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) return undefined;
  const mimeType = imageMimeTypeFromBytes(bytes);
  if (mimeType === null) return undefined;
  return {
    data: { mimeType, base64: Buffer.from(bytes).toString("base64") },
    sizeBytes,
  };
};

const decodeBase64Image = (
  image: ImageData,
): { readonly bytes: Buffer; readonly resolved: ResolvedImage } | undefined => {
  const bytes = Buffer.from(image.base64, "base64");
  const resolved = imageFromBytes(bytes);
  return resolved === undefined ? undefined : { bytes, resolved };
};

const hashKey = (bytes: Uint8Array): string =>
  `sha256:${NodeCrypto.createHash("sha256").update(bytes).digest("hex")}`;

const attachmentFromRef = (ref: ImageRef): ChatImageAttachment | undefined => {
  if (!ref.key.startsWith(ATTACHMENT_KEY_PREFIX)) return undefined;
  const decodedId = decodeAttachmentId(ref.key.slice(ATTACHMENT_KEY_PREFIX.length));
  if (Option.isNone(decodedId)) return undefined;
  return {
    type: "image",
    id: decodedId.value,
    name: ref.name,
    mimeType: ref.mimeType,
    sizeBytes: ref.sizeBytes,
  };
};

const imagesOf = (entry: TranscriptEntry): ReadonlyArray<ImageRef> => {
  if (entry.role === "user" || entry.role === "tool") return entry.images ?? [];
  return [];
};

export const makeImageStore: Effect.Effect<
  ImageStore,
  never,
  ProviderHost.ProviderHost | FileSystem.FileSystem
> = Effect.gen(function* () {
  const providerHost = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const toolImages = new Map<string, ResolvedImage>();
  let toolImageBytes = 0;

  const readAttachmentImage = (
    attachment: ChatImageAttachment,
  ): Effect.Effect<ResolvedImage | undefined> => {
    const resolvedPath = providerHost.resolveAttachmentPath(attachment);
    if (resolvedPath === null) return Effect.undefined;
    return fileSystem.readFile(resolvedPath).pipe(
      Effect.map(imageFromBytes),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const fromAttachment: ImageStore["fromAttachment"] = Effect.fn("ImageStore.fromAttachment")(
    function* (attachment: ChatImageAttachment) {
      const image = yield* readAttachmentImage(attachment);
      if (image === undefined) return undefined;
      return {
        key: `${ATTACHMENT_KEY_PREFIX}${attachment.id}`,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: image.sizeBytes,
      };
    },
  );

  const save: ImageStore["save"] = (image, name) => {
    const decoded = decodeBase64Image(image);
    if (decoded === undefined) return undefined;
    const { bytes, resolved } = decoded;
    const key = hashKey(bytes);
    const existing = toolImages.get(key);
    if (existing !== undefined) {
      toolImages.delete(key);
      toolImages.set(key, existing);
      return {
        key,
        name,
        mimeType: existing.data.mimeType,
        sizeBytes: existing.sizeBytes,
      };
    }
    while (toolImageBytes + resolved.sizeBytes > MAX_TOOL_IMAGE_BYTES && toolImages.size > 0) {
      const oldest = toolImages.entries().next().value;
      if (oldest === undefined) break;
      toolImages.delete(oldest[0]);
      toolImageBytes -= oldest[1].sizeBytes;
    }
    toolImages.set(key, resolved);
    toolImageBytes += resolved.sizeBytes;
    return {
      key,
      name,
      mimeType: resolved.data.mimeType,
      sizeBytes: resolved.sizeBytes,
    };
  };

  const resolveRef = (ref: ImageRef): Effect.Effect<ResolvedImage | undefined> => {
    if (ref.key.startsWith(ATTACHMENT_KEY_PREFIX)) {
      const attachment = attachmentFromRef(ref);
      return attachment === undefined ? Effect.undefined : readAttachmentImage(attachment);
    }
    const stored = toolImages.get(ref.key);
    return Effect.succeed(
      stored === undefined ? undefined : { data: stored.data, sizeBytes: stored.sizeBytes },
    );
  };

  let lastResolved = new Map<string, ResolvedImage>();

  const resolve: ImageStore["resolve"] = Effect.fn("ImageStore.resolve")(function* (
    entries: ReadonlyArray<TranscriptEntry>,
  ) {
    const resolved = new Map<string, ImageData>();
    const nextResolved = new Map<string, ResolvedImage>();
    const seen = new Set<string>();
    let totalBytes = 0;
    let full = false;
    for (let entryIndex = entries.length - 1; entryIndex >= 0 && !full; entryIndex -= 1) {
      const images = imagesOf(entries[entryIndex]!);
      for (let imageIndex = images.length - 1; imageIndex >= 0; imageIndex -= 1) {
        if (resolved.size >= MAX_REQUEST_IMAGES) {
          full = true;
          break;
        }
        const ref = images[imageIndex]!;
        if (seen.has(ref.key)) continue;
        seen.add(ref.key);
        const image = lastResolved.get(ref.key) ?? (yield* resolveRef(ref));
        if (image === undefined) continue;
        if (totalBytes + image.sizeBytes > MAX_REQUEST_IMAGE_BYTES) continue;
        resolved.set(ref.key, image.data);
        nextResolved.set(ref.key, image);
        totalBytes += image.sizeBytes;
      }
    }
    lastResolved = nextResolved;
    return resolved;
  });

  return { fromAttachment, save, resolve };
});
