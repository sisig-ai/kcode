import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  PreviewFindInPageInput,
  PreviewFindResult,
  PreviewStopFindInPageInput,
  PREVIEW_FIND_TEXT_MAX_LENGTH,
  PREVIEW_SCREENSHOT_MAX_BASE64_LENGTH,
  PreviewScreenshotResult,
} from "./preview.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { WS_METHODS } from "./rpc.ts";
import { AuthPreviewOperateScope } from "./auth.ts";

const decodeFindInput = Schema.decodeUnknownExit(PreviewFindInPageInput);
const decodeFindResult = Schema.decodeUnknownExit(PreviewFindResult);
const encodeFindResult = Schema.encodeSync(PreviewFindResult);
const decodeStopFindInput = Schema.decodeUnknownExit(PreviewStopFindInPageInput);
const encodeStopFindInput = Schema.encodeSync(PreviewStopFindInPageInput);
const decodeScreenshotResult = Schema.decodeUnknownExit(PreviewScreenshotResult);

const findInput = {
  threadId: "thread-1",
  tabId: "tab-1",
  text: "needle",
  forward: true,
  newSession: true,
};

describe("preview find and screenshot contracts", () => {
  it("accepts find input up to the text cap and rejects longer queries", () => {
    expect(decodeFindInput(findInput)._tag).toBe("Success");
    expect(
      decodeFindInput({
        ...findInput,
        text: "n".repeat(PREVIEW_FIND_TEXT_MAX_LENGTH + 1),
      })._tag,
    ).toBe("Failure");
  });

  it("round-trips find results and stop inputs with and without a session id", () => {
    const legacyResult = {
      threadId: "thread-1",
      tabId: "tab-1",
      activeMatchOrdinal: 1,
      matches: 3,
      finalUpdate: true,
    };
    for (const result of [legacyResult, { ...legacyResult, sessionId: "find-1" }]) {
      const decoded = decodeFindResult(result);
      expect(decoded._tag).toBe("Success");
      if (decoded._tag === "Success")
        expect(decodeFindResult(encodeFindResult(decoded.value))._tag).toBe("Success");
    }
    const stopInput = { threadId: "thread-1", tabId: "tab-1" };
    for (const input of [stopInput, { ...stopInput, sessionId: "find-1" }]) {
      const decoded = decodeStopFindInput(input);
      expect(decoded._tag).toBe("Success");
      if (decoded._tag === "Success")
        expect(decodeStopFindInput(encodeStopFindInput(decoded.value))._tag).toBe("Success");
    }
  });

  it("decodes screenshot results within the base64 cap", () => {
    expect(
      decodeScreenshotResult({
        data: "aGVsbG8=",
        mimeType: "image/png",
        sizeBytes: 5,
        width: 1,
        height: 1,
      })._tag,
    ).toBe("Success");
    expect(
      decodeScreenshotResult({
        data: "A".repeat(PREVIEW_SCREENSHOT_MAX_BASE64_LENGTH + 1),
        mimeType: "image/png",
        sizeBytes: 1,
      })._tag,
    ).toBe("Failure");
  });

  it("guards the new tab operations with the preview operate scope", () => {
    for (const method of [
      WS_METHODS.previewCaptureScreenshot,
      WS_METHODS.previewFindInPage,
      WS_METHODS.previewStopFindInPage,
    ]) {
      expect(clientRpcRequiredScopes(method, findInput)).toEqual([AuthPreviewOperateScope]);
    }
  });
});
