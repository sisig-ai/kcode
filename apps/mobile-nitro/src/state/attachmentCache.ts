import { PastedTextAttachmentSource } from "@kcode/contracts";
import type { PickedAttachment } from "app-kcodeuikit";
import * as Schema from "effect/Schema";

import { kcodePlatform } from "../platform/native.ts";

export const SavedDraftAttachment = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["image", "video", "file"]),
  path: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  thumbnailPath: Schema.String,
  source: Schema.optionalKey(PastedTextAttachmentSource),
});

/** Deletes the attachments' cached copies. */
export function discardAttachmentFiles(attachments: ReadonlyArray<PickedAttachment>): void {
  for (const attachment of attachments) {
    void kcodePlatform()
      .removeCacheFiles(attachment.path)
      .catch(() => undefined);
    if (attachment.thumbnailPath !== "") {
      void kcodePlatform()
        .removeCacheFiles(attachment.thumbnailPath)
        .catch(() => undefined);
    }
  }
}
