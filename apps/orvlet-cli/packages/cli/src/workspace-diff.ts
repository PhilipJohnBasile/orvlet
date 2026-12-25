// Read-only local /diff output; the existing Git adapter owns bounded child execution.
import { runGitCommand, type RunGit } from "./review/git-diff.js";

export const WORKSPACE_DIFF_MAX_BYTES = 1024 * 1024;
export const WORKSPACE_DIFF_TIMEOUT_MS = 10_000;

export function escapeGitTerminalControls(text: string): string {
  return text.replace(
    // eslint-disable-next-line no-control-regex -- Escape terminal controls from untrusted Git output.
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export async function readWorkspaceDiff(
  cwd: string,
  source: "unstaged" | "staged",
  signal: AbortSignal,
  runGit: RunGit = runGitCommand,
): Promise<string> {
  const read = async (args: string[]) => {
    signal.throwIfAborted();
    const result = await runGit(args, cwd, {
      signal,
      maxBuffer: WORKSPACE_DIFF_MAX_BYTES,
      timeout: WORKSPACE_DIFF_TIMEOUT_MS,
    });
    signal.throwIfAborted();
    if (result.code !== 0)
      throw new Error(
        "Git inspection failed. Check that this workspace is a Git working tree; each operation is limited to 10 seconds and 1 MiB. No partial patch is shown.",
      );
    return result.stdout;
  };
  const patch = await read([
    "diff",
    ...(source === "staged" ? ["--cached"] : []),
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--",
  ]);
  const untracked =
    source === "unstaged"
      ? (await read(["ls-files", "--others", "--exclude-standard", "-z"]))
          .split("\0")
          .filter(Boolean)
      : [];
  return escapeGitTerminalControls(
    [
      `${source === "staged" ? "Staged" : "Unstaged"} tracked changes`,
      patch.trimEnd() || "No tracked changes.",
      ...(untracked.length
        ? [
            "Untracked files (contents not included):",
            ...untracked.map((path) => JSON.stringify(path)),
          ]
        : []),
    ].join("\n"),
  );
}
