import { assert, it } from "@effect/vitest";

import { containsSecret } from "./secrets.ts";

it("detects the common key and token shapes", () => {
  assert.isTrue(containsSecret("sk-abcdefghijklmnopqrstuvwx"));
  assert.isTrue(containsSecret("ghp_abcdefghijklmnopqrstuvwxyz0123"));
  assert.isTrue(containsSecret("github_pat_abcdefghijklmnopqrstuvwxyz0123"));
  assert.isTrue(containsSecret("xoxb-1234-5678-abcdefgh"));
  assert.isTrue(containsSecret("AKIAABCDEFGHIJKLMNOP"));
  assert.isTrue(containsSecret("-----BEGIN RSA PRIVATE KEY-----"));
  assert.isTrue(
    containsSecret(
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    ),
  );
});

it("leaves ordinary prose alone", () => {
  assert.isFalse(containsSecret("The deploy uses bun on Fridays."));
  assert.isFalse(containsSecret("sk-short"));
  assert.isFalse(containsSecret("AKIA123"));
});
