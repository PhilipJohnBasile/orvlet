// ============================================================
// Workflow draft catalogue
// ============================================================
// Every script taken by the tool must live on disk; the file is the handoff between two model submissions: diagnosed as
// the file number, the next submission passes `path`, with no need to resend the 20,000-token script again. The internal text is so
// Only one entry point—`CreateWorkflow` / `AmendWorkflow` / the center starts directly when it receives a script that did not come from the file, then
// Write one here.
//
// Location `<cwd>/.orvlet/workflow-drafts/`, and `.orvlet/workflows/` (the user's definitions storage,
// `.orvlet/workflow-runs/` (the entry per run) level. The directory contains a `.gitignore: *`, written and
// dynamic-workflow-runtime/src/child-entry-file.ts literally composed (this note records the judgment): only in the absence
// Written once, the user changes it and never moves it again, and the project's own `.gitignore` is left untouched.
//
// **Best effort**: do not check out (read-only); `.orvlet` is a regular file, filled) do not let the call fail, return
// `undefined`: the model reads back the old wording "rework the script and submit it again" and **does not** return to the temporary list — a
// A draft the user cannot find in the project is not worth a path.

// Drafts go through the guarded write path (specs/tool-approvals.md): `.orvlet` linked into Orvlet's
// storage must not turn a draft into a global workflow.
import { mkdirGuarded, writeFileGuarded } from "@orvlet/shared/command-sandbox-spawn";
import path from "node:path";
import {
  SAVED_WORKFLOW_FILE_EXTENSION,
  WORKFLOW_DRAFTS_DIR,
  createWorkflowPhaseNames,
  type CreateWorkflowCausalityGraph,
} from "@orvlet/contracts";

/**
 * Document name **must not** contain: anything other than Unicode letters, digits, and `_ . -`.
 *
 * This is deliberately stricter than the name used for storage (pure ASCII): the saved name becomes a CLI parameter and a URL, and as long as possible
 * must exist on three platforms' file systems, and let people and models recognize which workflow this is—and in real runs the name and stage name
 * are almost all in Chinese (note: the ASCII version names each draft `workflow-N`, so two completely different
 * workflows cannot be distinguished in a directory.) What is lost outside that character set is the path separator and the Windows reserved characters
 * (`/ \ : * ? " < > |`), whitespace and control characters, and therefore path traversal is still impossible.
 */
const WORKFLOW_DRAFT_SLUG_DROP_PATTERN = /[^\p{L}\p{N}_.-]/gu;

/** Whitespace becomes one `-`: `PR review #12` → `PR-review-12`, more recognizable than `PRreview12`. */
const WORKFLOW_DRAFT_WHITESPACE_PATTERN = /\s+/gu;

/** Document name length limit, the same number as `SAVED_WORKFLOW_MAX_NAME_CHARS`, for the same reason (the platform PATH_MAX). */
const WORKFLOW_DRAFT_MAX_SLUG_CHARS = 64;

/**
 * The name has no available characters (the Chinese name is the most common one).
 */
const WORKFLOW_DRAFT_FALLBACK_SLUG = "workflow";

/**
 * The same name is the same, the same, and the same, when the same name is, the same is the same; when the same is, the one is the same
 * `undefined`) more than an infinite cycle — the draft is easy, not a part of correctness.
 */
const WORKFLOW_DRAFT_MAX_ATTEMPTS = 1_000;

interface WriteWorkflowDraftInput {
  /**
   * session directory; drafts left in it `.orvlet/workflow-drafts/` Absence means the host has no work directory concept
   * (The port stub / No session on the bottom), at this time no place to write, is equivalent to failure to write.
   */
  cwd: string | undefined;
  /** run The name of the exhibition, used to draw the name of the document. */
  name: string;
  /** The letter is not written and is not written ( saved The source is linked to data blocks). */
  source: string;
}

/**
 * Write a draft, return its absolute path; write cannot return `undefined`(Never to go away).
 *
 * **Every time I submit a new document**, Including one should go `path` Submission: the draft is never covered behind the model,
 * Otherwise, one erroneous repeated submission will delete the user’s editing `-2`, `-3`… Sustainable and used
 * `wx` (exclusive creation) is dissolved — two parallel submissions are therefore impossible to fall into the same document, "first stat write again" that kind of writing.
 */
export async function writeWorkflowDraft(
  input: WriteWorkflowDraftInput,
): Promise<{ path: string } | undefined> {
  if (input.cwd === undefined || input.cwd === "") return undefined;
  try {
    const dir = path.join(input.cwd, WORKFLOW_DRAFTS_DIR);
    await mkdirGuarded(dir);
    await writeDraftGitignore(dir);
    const slug = workflowDraftSlug(input.name);
    for (let attempt = 1; attempt <= WORKFLOW_DRAFT_MAX_ATTEMPTS; attempt += 1) {
      const fileName = `${attempt === 1 ? slug : `${slug}-${attempt}`}${SAVED_WORKFLOW_FILE_EXTENSION}`;
      const filePath = path.join(dir, fileName);
      try {
        // `wx`: The documents are already in report EEXIST, So the"Name by"and"The name"The same atomic movement.
        await writeFileGuarded(filePath, input.source, { exclusive: true });
        return { path: filePath };
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
    }
    return undefined;
  } catch {
    // Do you do everything you can: not to write in the catalogue`.orvlet` It is a document, full……This time there’s no proposal. – This time there is no proposal
    // Returning the old document, the tool call itself is completed as usual.
    return undefined;
  }
}

/**
 * What the design should be called: the model given `name` priority; not to take the script first `phase("…")` the literal amount — the phase is each
 * The script must be written and directed to the user in the user language (`CreateWorkflow` described Phases The rule, so it is
 * When there is no name, the thing is the most like the name; even the stage does not fall to the bottom of the word.
 *
 * Not intentionally run The label’s bottom (screen first line): the first line in the real disk is mostly `// ==== Type of Results ====` This note is extensive.
 */
export function resolveWorkflowDraftName(
  name: string | undefined,
  graph: Pick<CreateWorkflowCausalityGraph, "phases"> | undefined,
): string {
  if (name !== undefined && name.trim() !== "") return name;
  return createWorkflowPhaseNames(graph)?.[0] ?? WORKFLOW_DRAFT_FALLBACK_SLUG;
}

/**
 * The name → The name of the document is linked `-`, The letter ( Unicode the letter / The numbers / `_ . -`)The outside is lost
 * Up to the top limit (not to the code point) UTF-16 Units, not to cut one word into a half agent pair; nothing remains, or only a bit remains
 * (`.` / `..` It is a directory item, not a document name) when using the bottom word.
 */
function workflowDraftSlug(name: string): string {
  const reduced = Array.from(
    name
      .trim()
      .replace(WORKFLOW_DRAFT_WHITESPACE_PATTERN, "-")
      .replace(WORKFLOW_DRAFT_SLUG_DROP_PATTERN, ""),
  )
    .slice(0, WORKFLOW_DRAFT_MAX_SLUG_CHARS)
    .join("")
    .replace(/^[.-]+|[.-]+$/gu, "");
  if (reduced === "" || /^\.+$/u.test(reduced)) return WORKFLOW_DRAFT_FALLBACK_SLUG;
  return reduced;
}

/** In the catalogue `.gitignore`, Write only once when absent (use changes it no longer). */
async function writeDraftGitignore(dir: string): Promise<void> {
  try {
    await writeFileGuarded(path.join(dir, ".gitignore"), "*\n", { exclusive: true });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
