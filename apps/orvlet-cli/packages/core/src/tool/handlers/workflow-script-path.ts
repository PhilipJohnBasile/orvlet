// ============================================================
// How the workflow script file path is written for the model
// ============================================================
// The one thing that stays constant is **the absolute path**: it is part of the run identity, and while the session working directory changes (`cd`,
// or another session reads the same run), the relative path still has to be resolved elsewhere, against other files.
//
// But the model should see it as written from the workspace: what it is about to do is `Edit` this file, and the workspace-relative path
// is exactly the one it uses when reading the file elsewhere. They differ only by this pure function — sharing one keeps all three sites consistent.
// (the final notification, `GetWorkflowRun`, the tool response), so the three sites can never drift apart.

import path from "node:path";

/**
 * Return the script's absolute path as the model sees it: the workspace-relative path under the session directory.
 * Otherwise, it is the absolute path.
 *
 * "Inside the workspace" means the result of `path.relative` does not start with `..` and is not absolute —
 * one check that blocks two non-relative cases at once: a sibling path outside the directory (`../other/x.dwf.ts`, whose relative form
 * would falsely claim the file is in the workspace), and a Windows cross-drive path (`C:` → `D:`, where `path.relative`
 * returns an absolute path); an empty result (the path exactly equals the working directory) also returns the absolute path, since the empty string is not a
 * `Edit` file name.
 *
 * An absent `cwd` means the host has no working-directory concept (a stub for some port / no session context), so no relative form exists then.
 */
export function describeWorkflowScriptPath(absolutePath: string, cwd: string | undefined): string {
  if (cwd === undefined || cwd === "") return absolutePath;
  const relative = path.relative(cwd, absolutePath);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return absolutePath;
  }
  return relative;
}
