import type { PreviewNavStatus, PreviewRuntime, PreviewSessionSnapshot } from "@kcode/contracts";
import { previewPdfAssetUrl } from "@kcode/shared/preview";
import { base64Bytes } from "~/lib/base64";

export function previewPdfUrl(
  navStatus: PreviewNavStatus,
  environmentHttpBaseUrl: string | null,
): string | null {
  return navStatus._tag === "Success"
    ? previewPdfAssetUrl(navStatus.url, environmentHttpBaseUrl)
    : null;
}

export function isServerPreviewPdf(
  navStatus: PreviewNavStatus,
  environmentHttpBaseUrl: string | null,
): boolean {
  return previewPdfUrl(navStatus, environmentHttpBaseUrl) !== null;
}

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
