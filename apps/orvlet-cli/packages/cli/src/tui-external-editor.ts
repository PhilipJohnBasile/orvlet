// The external editor for the composer draft (ledger row 1933, specs/tui-v537-cli-refresh.md): Ctrl+G
// writes the draft to a private temporary file, runs `$VISUAL` (else `$EDITOR`, else `vi`) on it with the
// terminal, and returns the edited text. With the `editorLastResponse` setting the agent's last response
// is added below the draft as commented-out lines (`# ...` under a marker line); that block is removed
// when the editor returns, so only the user's own text comes back.
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TuiEditDraftExternally, TuiExternalEditorResult } from "@orvlet/tui";

export const EDITOR_RESPONSE_MARKER = "# Agent's last response (commented out; these lines are removed when you save and close):";
const MAX_RESPONSE_CHARS = 40_000;

/** The text the editor opens: the draft, then (when asked) the last response as `# ` lines under the marker. */
export function buildEditorFile(draft: string, lastResponse?: string): string {
  const base = draft.endsWith("\n") ? draft : `${draft}\n`;
  const response = lastResponse?.trim();
  if (!response) return base;
  const clipped = response.length > MAX_RESPONSE_CHARS ? `${response.slice(0, MAX_RESPONSE_CHARS)}\n[truncated]` : response;
  const commented = clipped.split(/\r?\n/u).map((line) => (line.length > 0 ? `# ${line}` : "#"));
  return `${base}\n${EDITOR_RESPONSE_MARKER}\n${commented.join("\n")}\n`;
}

/**
 * Removes the commented-out response block: the marker line and the lines right after it that start
 * with `#`. Without the marker (the user deleted it) nothing is removed, so a user's own `#` lines are safe.
 */
export function stripEditorComments(text: string): string {
  const lines = text.split(/\r?\n/u);
  const start = lines.findIndex((line) => line === EDITOR_RESPONSE_MARKER);
  let kept = lines;
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && (lines[end] === "#" || lines[end]!.startsWith("# "))) end += 1;
    kept = [...lines.slice(0, start), ...lines.slice(end)];
  }
  return kept.join("\n").replace(/\s+$/u, "");
}

/** `code --wait`, `"/Applications/My Editor" -w`: whitespace-separated words with simple quoting; never a shell. */
export function splitEditorCommand(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: string | undefined;
  let started = false;
  for (const char of command.trim()) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/u.test(char)) {
      if (current || started) words.push(current);
      current = "";
      started = false;
    } else {
      current += char;
    }
  }
  if (current || started) words.push(current);
  return words;
}

export function resolveEditorCommand(env: NodeJS.ProcessEnv): string[] {
  const configured = [env.VISUAL, env.EDITOR].find((value) => value !== undefined && value.trim().length > 0);
  const words = splitEditorCommand(configured ?? "vi");
  return words.length > 0 ? words : ["vi"];
}

export interface ExternalEditorDeps {
  env?: NodeJS.ProcessEnv;
  stdio?: "inherit" | "ignore";
  /** Where the private temporary directory goes; defaults to the OS temporary directory. */
  tempRoot?: string;
}

export function createExternalEditor(deps: ExternalEditorDeps = {}): TuiEditDraftExternally {
  return async ({ text, lastResponse }): Promise<TuiExternalEditorResult> => {
    const [file, ...args] = resolveEditorCommand(deps.env ?? process.env);
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(deps.tempRoot ?? tmpdir(), "orvlet-draft-"));
      await chmod(directory, 0o700);
      const path = join(directory, "draft.md");
      const initial = buildEditorFile(text, lastResponse);
      await writeFile(path, initial, { encoding: "utf8", mode: 0o600 });
      const outcome = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
        const child = spawn(file!, [...args, path], {
          env: deps.env ?? process.env,
          stdio: deps.stdio ?? "inherit",
          windowsHide: true,
        });
        child.once("error", (error) => resolve({ code: null, error }));
        child.once("close", (code) => resolve({ code }));
      });
      if (outcome.error) return { status: "failed", reason: `Could not start the editor "${file}": ${outcome.error.message}` };
      if (outcome.code !== 0) return { status: "failed", reason: `The editor "${file}" exited with code ${outcome.code}; the draft was kept.` };
      const edited = stripEditorComments(await readFile(path, "utf8"));
      return edited === text.replace(/\s+$/u, "") ? { status: "unchanged" } : { status: "edited", text: edited };
    } catch (error) {
      return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}
