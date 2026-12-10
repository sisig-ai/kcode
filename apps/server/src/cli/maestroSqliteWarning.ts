/**
 * Loading node:sqlite emits this warning before a handler runs, and Node
 * prints warnings from its default `warning` listener, so take over that event.
 */
const onWarning = (warning: Error): void => {
  if (warning.name === "ExperimentalWarning" && warning.message.includes("SQLite")) {
    return;
  }
  process.stderr.write(`${warning.name}: ${warning.message}\n`);
};

export function suppressSqliteExperimentalWarnings(): void {
  if (process.listeners("warning").includes(onWarning)) return;
  // SQLite reader and checkpoint workers load node:sqlite in their own
  // threads, outside this listener. Workers inherit the environment at
  // spawn, and a DB worker emits no warning besides the SQLite one.
  process.env.NODE_NO_WARNINGS = "1";
  process.removeAllListeners("warning");
  process.on("warning", onWarning);
}
