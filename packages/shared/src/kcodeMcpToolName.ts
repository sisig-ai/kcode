/** Server prefixes harnesses put before a KCode MCP tool name. No bare KCode tool starts with one. */
export const KCODE_MCP_TOOL_NAME_PREFIXES: ReadonlyArray<string> = [
  "mcp__kcode-direct__",
  "mcp__kcode__",
  "mcp_kcode_",
  "kcode-direct:",
  "kcode-direct/",
  "kcode-direct.",
  "kcode:",
  "kcode/",
  "kcode.",
];

/** OpenCode v2 registers KCode per thread as `kcode-<16 hex>` and names tools `<server>_<tool>`. */
export const KCODE_MCP_HASHED_SERVER_PREFIX_SOURCE = "^kcode-[0-9a-f]{16}_";

/** OpenCode v1 names tools `kcode_<tool>`, which collides with bare names such as `kcode_thread_list`. */
export const KCODE_MCP_AMBIGUOUS_TOOL_NAME_PREFIX = "kcode_";

export const normalizeKcodeMcpToolName = (
  rawName: string,
  isKnownTool: (name: string) => boolean,
): string => {
  const name = rawName.trim();
  if (isKnownTool(name)) return name;
  for (const prefix of KCODE_MCP_TOOL_NAME_PREFIXES) {
    if (name.startsWith(prefix)) return name.slice(prefix.length);
  }
  const hashed = new RegExp(KCODE_MCP_HASHED_SERVER_PREFIX_SOURCE).exec(name);
  if (hashed !== null) return name.slice(hashed[0]!.length);
  if (name.startsWith(KCODE_MCP_AMBIGUOUS_TOOL_NAME_PREFIX)) {
    const remainder = name.slice(KCODE_MCP_AMBIGUOUS_TOOL_NAME_PREFIX.length);
    if (isKnownTool(remainder)) return remainder;
  }
  return name;
};
