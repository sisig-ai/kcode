// OpenCode has no batch tool: parallel calls in one response are the batch, and each call is
// still permission-checked on its own.
const parallelToolInstructions = (shellTool: string, executeNote: string) => `<parallel_tool_calls>
Send independent tool calls together in one response; they run in parallel. A response holding one lone \`read\`, \`grep\` or \`glob\` is usually a missed batch: first work out every file, range and search you will need next, then send them all at once, with read-only \`${shellTool}\` commands and \`edit\`s to different files alongside. Wait for a result only when the next call needs it. Edits to one file go one at a time.${executeNote}
</parallel_tool_calls>`;

export function openCodeParallelToolInstructions(generation: "v1" | "v2"): string {
  return generation === "v2"
    ? parallelToolInstructions(
        "shell",
        " Never call `read`, `grep`, `glob`, `edit`, `write` or `shell` inside `execute`.",
      )
    : parallelToolInstructions("bash", "");
}
