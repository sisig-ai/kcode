import { assert, describe, it } from "vite-plus/test";

import { KCODE_PIERRE_ICONS } from "./pierre-icons";

describe("Pierre file icons", () => {
  it("ships every custom icon referenced by the extended resolver", () => {
    const customIconNames = new Set(
      [
        ...Object.values(KCODE_PIERRE_ICONS.byFileName),
        ...Object.values(KCODE_PIERRE_ICONS.byFileExtension),
      ].filter((name) => name.startsWith("kcode-")),
    );
    for (const iconName of customIconNames) {
      assert.include(KCODE_PIERRE_ICONS.spriteSheet, `id="${iconName}"`);
    }
  });
});
