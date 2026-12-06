import { describe, expect, it } from "vite-plus/test";

import {
  clerkFrontendApiHostnameFromPublishableKey,
  clerkFrontendApiUrlFromPublishableKey,
} from "./relayAuth.ts";

const clerkPublishableKey = (hostname: string): string => `pk_test_${btoa(`${hostname}$`)}`;

describe("Clerk relay auth", () => {
  it("derives a custom Frontend API hostname from a Clerk publishable key", () => {
    expect(
      clerkFrontendApiHostnameFromPublishableKey(clerkPublishableKey("clerk.kcode.local")),
    ).toBe("clerk.kcode.local");
    expect(clerkFrontendApiUrlFromPublishableKey(clerkPublishableKey("clerk.kcode.local"))).toBe(
      "https://clerk.kcode.local",
    );
  });
});
