import type { PreviewRuntime, PreviewSessionSnapshot } from "@kcode/contracts";
import { base64Bytes } from "~/lib/base64";

export function legacyDesktopTabMoveTarget(input: {
  readonly hasPreviewBridge: boolean;
  readonly serverBrowser: boolean;
  readonly snapshot: Pick<PreviewSessionSnapshot, "runtime"> | null;
}): PreviewRuntime | null {
  return !input.hasPreviewBridge &&
    input.snapshot !== null &&
    input.snapshot.runtime !== "server" &&
    input.serverBrowser
    ? "server"
    : null;
}

export function previewScreenshotFile(
  tabId: string,
  result: { readonly data: string; readonly mimeType: "image/png" },
): File {
  return new File([base64Bytes(result.data) as Uint8Array<ArrayBuffer>], `preview-${tabId}.png`, {
    type: result.mimeType,
  });
}
