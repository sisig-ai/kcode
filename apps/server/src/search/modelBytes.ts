// oxlint-disable effecttsgo/node-builtin-import -- This module reads and resolves the bundled model file through Node's fs and module loader.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";

// Dev/test reads the pinned npm package file directly; packaged builds replace this module with base64 bytes.
export async function loadModelBytes(): Promise<Uint8Array> {
  const require = NodeModule.createRequire(import.meta.url);
  const filePath = require.resolve("mini-semantic-search/models/potion-base-8M.bin");
  return new Uint8Array(await NodeFSP.readFile(filePath));
}
