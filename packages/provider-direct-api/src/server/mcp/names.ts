// oxlint-disable-next-line effecttsgo/node-builtin-import -- tool names need a synchronous SHA-256 suffix.
import * as NodeCrypto from "node:crypto";

const MAX_TOOL_NAME_LENGTH = 64;
const HASH_SUFFIX_LENGTH = 9;
const INVALID_CHARACTER = /[^A-Za-z0-9_-]/g;

export const mcpToolName = (server: string, tool: string): string => {
  const raw = `mcp__${server}__${tool}`;
  const sanitized = raw.replace(INVALID_CHARACTER, "_");
  if (sanitized === raw && raw.length <= MAX_TOOL_NAME_LENGTH) return raw;
  const hash = NodeCrypto.createHash("sha256")
    .update(`${server}\0${tool}`)
    .digest("hex")
    .slice(0, 8);
  const prefix = sanitized.slice(0, MAX_TOOL_NAME_LENGTH - HASH_SUFFIX_LENGTH);
  return `${prefix}_${hash}`;
};
