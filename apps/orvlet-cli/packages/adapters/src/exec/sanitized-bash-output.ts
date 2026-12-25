import type { ChildProcess } from "node:child_process";
import { IO_DRAIN_TIMEOUT_MS, waitForPromise } from "./execution-utils.js";
import type { BashFileOutput } from "./bash-file-output.js";

/**
 * One masker receives both child pipes (row 3241). The shell prelude `exec 2>&1` already routes the
 * command's own stderr into stdout, so the merged order is preserved; pre-exec shell/sandbox stderr
 * arrives separately and is serialized through the same writer. Raw text is never emitted as an
 * event. The writer owns the file until the merged pipe reaches EOF.
 */
export function attachSanitizedBashOutput(child: ChildProcess, file: BashFileOutput): void {
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("data", (chunk: Buffer | string) => {
      void file.append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
  }
  child.once("close", () => {
    void file.finish();
  });
}

/**
 * Flushes every byte the child wrote before the snapshot. A descendant that still holds the pipe
 * does not block completion: the writer stays alive and keeps masking for later reads.
 */
export async function drainSanitizedBashOutput(
  closed: Promise<void>,
  file: BashFileOutput,
): Promise<void> {
  if (await waitForPromise(closed, IO_DRAIN_TIMEOUT_MS)) {
    await file.finish();
  } else {
    await file.flush();
  }
}
