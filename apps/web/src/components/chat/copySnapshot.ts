import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@kcode/shared/composerContextClipboard";

import { downloadMedia, readMediaPng } from "../media/mediaContent";
import { focusedClipboard } from "../../threadPopoutStore";
import { canCopyImageToClipboard } from "../../hooks/useCopyToClipboard";

export async function copySnapshot(src: string, text: string, fragment: string): Promise<void> {
  if (!canCopyImageToClipboard()) {
    await downloadMedia(src, "snapshot.png");
    return;
  }
  const formats = {
    "image/png": readMediaPng(src),
    "text/plain": new Blob([text], { type: "text/plain" }),
    "text/html": new Blob([encodeComposerContextClipboardHtml(text, fragment)], {
      type: "text/html",
    }),
  };
  // Start writing within the click gesture, before the image fetch or decode completes.
  try {
    await focusedClipboard().write([
      new ClipboardItem({
        ...formats,
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: new Blob([fragment], {
          type: COMPOSER_CONTEXT_CLIPBOARD_MIME,
        }),
      }),
    ]);
  } catch {
    // HTML carries the same snapshot metadata when custom clipboard formats are unsupported.
    await focusedClipboard().write([new ClipboardItem(formats)]);
  }
}
