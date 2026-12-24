import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const pidFile = process.argv[2];
if (pidFile !== undefined) NodeFS.writeFileSync(pidFile, `${process.pid}\n`, { flag: "a" });

const supportedVersion = process.env.FAKE_MCP_PROTOCOL_VERSION ?? "2025-11-25";
const imageBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const tools = [
  {
    name: "echo",
    title: "Echo Tool",
    description: "Echoes text back.",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    annotations: { title: "Echo", readOnlyHint: true },
  },
  {
    name: "fail",
    description: "Returns an error result.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: false },
  },
  {
    name: "image",
    description: "Returns an image.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  },
];

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const handle = (message) => {
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: supportedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mcp", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "notifications/initialized") return;
  if (message.method === "ping") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    return;
  }
  if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools } });
    return;
  }
  if (message.method === "tools/call") {
    const name = message.params?.name;
    const args = message.params?.arguments ?? {};
    if (name === "echo") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: `stdio:${args.text ?? ""}` }] },
      });
      return;
    }
    if (name === "fail") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: "stdio failure" }], isError: true },
      });
      return;
    }
    if (name === "image") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "image", mimeType: "image/png", data: imageBase64 }] },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32602, message: `Unknown tool ${String(name)}` },
    });
    return;
  }
  if (message.id !== undefined) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
  }
};

const lines = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (line.trim() === "") return;
  try {
    handle(JSON.parse(line));
  } catch {
    // Ignore malformed frames.
  }
});
lines.on("close", () => process.exit(0));
process.stdin.on("end", () => process.exit(0));
process.stdout.on("error", () => process.exit(0));
