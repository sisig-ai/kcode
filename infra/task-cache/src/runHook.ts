// @effect-diagnostics nodeBuiltinImport:off - runs inside Vite+ before project services start.
import { remoteCacheUrl } from "./remoteCache.ts";

export default function start({ root }: { readonly root: string }) {
  if (!remoteCacheUrl(root)) return;
  const finish = async () => {};
  return Object.assign(finish, {
    remoteCache:
      process.env.VP_REMOTE_CACHE || process.env.VP_KCODE_TASK_CACHE_MODE || "read-write",
  });
}
