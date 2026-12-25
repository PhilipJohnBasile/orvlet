// Child process for apply-patch-journal.row2360.test.ts: applies a patch and is killed on the second write.
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { applyPatchToolEntry } from "../src/tool/handlers/apply-patch.ts";

const [root, patchText] = process.argv.slice(2) as [string, string];
const real = new NodeFileSystemAdapter();
let writes = 0;
const port = new Proxy(real, {
  get(target, key) {
    if (key === "writeTextFile") {
      return async (...args: Parameters<NodeFileSystemAdapter["writeTextFile"]>) => {
        writes += 1;
        if (writes === 2) process.kill(process.pid, "SIGKILL");
        return target.writeTextFile(...args);
      };
    }
    const value = (target as never as Record<PropertyKey, unknown>)[key];
    return typeof value === "function" ? (value as Function).bind(target) : value;
  },
});
await applyPatchToolEntry.handler(
  { patch_text: patchText },
  {
    toolCallId: "call",
    traceId: "trace",
    abortSignal: new AbortController().signal,
    fileSystemPort: port,
    readFileState: new Map(),
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session",
  } as never,
);
