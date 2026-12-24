import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ChatImageAttachment,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestProviderHost from "@kcode/provider-testing/TestProviderHost";

import * as ProviderHost from "@kcode/provider-core/server/ProviderHost";
import { makeImageStore } from "./images.ts";
import type { ImageData, ImageRef, TranscriptEntry } from "./types.ts";

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_HEADER = [0xff, 0xd8, 0xff];

const bytesWithHeader = (header: ReadonlyArray<number>, size: number, marker = 0): Uint8Array => {
  const bytes = new Uint8Array(size);
  bytes.set(header);
  if (size > header.length) bytes[header.length] = marker;
  return bytes;
};

const imageData = (bytes: Uint8Array): ImageData => ({
  mimeType: "image/png",
  base64: Buffer.from(bytes).toString("base64"),
});

const layerTest = TestProviderHost.layer({}).pipe(Layer.provideMerge(NodeServices.layer));

describe("direct API image store", () => {
  it.layer(layerTest)("reads attachments by content type and never fails", (it) => {
    it.effect("reads an image attachment and detects its mime type from bytes", () =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const fs = yield* FileSystem.FileSystem;
        const attachment = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make("att-jpeg"),
          name: "photo.png",
          mimeType: "image/png",
          sizeBytes: 100,
        });
        const path = host.resolveAttachmentPath(attachment);
        expect(path).not.toBeNull();
        const bytes = bytesWithHeader(JPEG_HEADER, 120);
        yield* fs.writeFile(path!, bytes);
        const store = yield* makeImageStore;
        const ref = yield* store.fromAttachment(attachment);
        expect(ref).toEqual({
          key: "attachment:att-jpeg",
          name: "photo.png",
          mimeType: "image/png",
          sizeBytes: 120,
        });
        const resolved = yield* store.resolve([{ role: "user", text: "look", images: [ref!] }]);
        expect(resolved.get(ref!.key)).toEqual({
          mimeType: "image/jpeg",
          base64: Buffer.from(bytes).toString("base64"),
        });
      }),
    );

    it.effect("returns undefined for missing, unsupported and oversized attachments", () =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const fs = yield* FileSystem.FileSystem;
        const store = yield* makeImageStore;
        const missing = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make("att-missing"),
          name: "missing.png",
          mimeType: "image/png",
          sizeBytes: 10,
        });
        expect(yield* store.fromAttachment(missing)).toBeUndefined();

        const unsupported = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make("att-text"),
          name: "not-image.png",
          mimeType: "image/png",
          sizeBytes: 10,
        });
        yield* fs.writeFile(
          host.resolveAttachmentPath(unsupported)!,
          new TextEncoder().encode("hello"),
        );
        expect(yield* store.fromAttachment(unsupported)).toBeUndefined();

        const oversized = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make("att-large"),
          name: "large.png",
          mimeType: "image/png",
          sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
        });
        yield* fs.writeFile(
          host.resolveAttachmentPath(oversized)!,
          bytesWithHeader(PNG_HEADER, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1),
        );
        expect(yield* store.fromAttachment(oversized)).toBeUndefined();
      }),
    );
  });

  it.layer(layerTest)("saves tool images, resolves them and forgets them after a restart", (it) => {
    it.effect("saves, returns a content hash key, and resolves newest first", () =>
      Effect.gen(function* () {
        const store = yield* makeImageStore;
        const firstBytes = bytesWithHeader(PNG_HEADER, 32, 1);
        const secondBytes = bytesWithHeader(JPEG_HEADER, 48, 2);
        expect(
          store.save({ mimeType: "image/png", base64: "not an image" }, "bad.png"),
        ).toBeUndefined();
        expect(
          store.save(
            imageData(bytesWithHeader(PNG_HEADER, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1)),
            "large.png",
          ),
        ).toBeUndefined();
        const first = store.save(imageData(firstBytes), "first.png");
        const second = store.save(imageData(secondBytes), "second.png");
        expect(first?.key).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(first?.mimeType).toBe("image/png");
        expect(second?.mimeType).toBe("image/jpeg");
        const entries: ReadonlyArray<TranscriptEntry> = [
          { role: "user", text: "old", images: [first!] },
          {
            role: "tool",
            toolCallId: "c1",
            toolName: "t",
            output: "",
            isError: false,
            images: [second!],
          },
        ];
        const map = yield* store.resolve(entries);
        expect([...map.keys()]).toEqual([second!.key, first!.key]);
        expect(map.get(second!.key)).toEqual({
          mimeType: "image/jpeg",
          base64: Buffer.from(secondBytes).toString("base64"),
        });
        expect(map.get(first!.key)).toEqual(imageData(firstBytes));

        const restarted = yield* makeImageStore;
        expect((yield* restarted.resolve(entries)).size).toBe(0);
      }),
    );

    it.effect("caps a request at 50 newest images and 7 MB of raw bytes", () =>
      Effect.gen(function* () {
        const store = yield* makeImageStore;
        const refs: Array<ImageRef> = [];
        for (let index = 0; index < 51; index += 1) {
          const bytes = bytesWithHeader(PNG_HEADER, 16, index);
          const ref = store.save(imageData(bytes), `image-${index}.png`);
          expect(ref).toBeDefined();
          refs.push(ref!);
        }
        const entries: ReadonlyArray<TranscriptEntry> = [
          { role: "user", text: "all", images: refs },
        ];
        const limited = yield* store.resolve(entries);
        expect(limited.size).toBe(50);
        expect(limited.has(refs[0]!.key)).toBe(false);
        expect(limited.has(refs[50]!.key)).toBe(true);

        const bigStore = yield* makeImageStore;
        const olderBytes = bytesWithHeader(PNG_HEADER, 4 * 1024 * 1024, 1);
        const newerBytes = bytesWithHeader(PNG_HEADER, 4 * 1024 * 1024, 2);
        const older = bigStore.save(imageData(olderBytes), "older.png")!;
        const newer = bigStore.save(imageData(newerBytes), "newer.png")!;
        const byteLimited = yield* bigStore.resolve([
          { role: "user", text: "old", images: [older] },
          {
            role: "tool",
            toolCallId: "c2",
            toolName: "t",
            output: "",
            isError: false,
            images: [newer],
          },
        ]);
        expect([...byteLimited.keys()]).toEqual([newer.key]);
      }),
    );
  });

  it.layer(layerTest)("resolves attachments from history and leaves missing ones out", (it) => {
    it.effect("loads an attachment ref from disk", () =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const fs = yield* FileSystem.FileSystem;
        const store = yield* makeImageStore;
        const attachment = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make("att-history"),
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 64,
        });
        const bytes = bytesWithHeader(PNG_HEADER, 64, 7);
        yield* fs.writeFile(host.resolveAttachmentPath(attachment)!, bytes);
        const ref = yield* store.fromAttachment(attachment);
        expect(ref).toBeDefined();
        const missingRef: ImageRef = {
          key: "attachment:att-absent",
          name: "absent.png",
          mimeType: "image/png",
          sizeBytes: 10,
        };
        const resolved = yield* store.resolve([
          { role: "user", text: "both", images: [missingRef, ref!] },
        ]);
        expect([...resolved.keys()]).toEqual([ref!.key]);
        expect(resolved.get(ref!.key)).toEqual(imageData(bytes));
      }),
    );

    it.effect("reuses attachment images from the previous resolve without reading them again", () =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const fs = yield* FileSystem.FileSystem;
        let reads = 0;
        const counting = FileSystem.FileSystem.of({
          ...fs,
          readFile: (path) => {
            reads += 1;
            return fs.readFile(path);
          },
        });
        const store = yield* makeImageStore.pipe(
          Effect.provideService(FileSystem.FileSystem, counting),
        );
        const attachment = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make("att-cache"),
          name: "cached.png",
          mimeType: "image/png",
          sizeBytes: 64,
        });
        const bytes = bytesWithHeader(PNG_HEADER, 64, 9);
        yield* fs.writeFile(host.resolveAttachmentPath(attachment)!, bytes);
        const ref = yield* store.fromAttachment(attachment);
        expect(ref).toBeDefined();
        const entries: ReadonlyArray<TranscriptEntry> = [
          { role: "user", text: "look", images: [ref!] },
        ];
        const first = yield* store.resolve(entries);
        expect(reads).toBe(2);
        expect(first.get(ref!.key)).toEqual(imageData(bytes));
        const second = yield* store.resolve(entries);
        expect(reads).toBe(2);
        expect(second.get(ref!.key)).toEqual(imageData(bytes));
      }),
    );
  });
});
