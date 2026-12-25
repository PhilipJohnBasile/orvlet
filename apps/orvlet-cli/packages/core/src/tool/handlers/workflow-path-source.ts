// ============================================================
// `path` source: read a script file on disk as the execution fact
// ============================================================
//
// The four parts of this section are shared (`CreateWorkflow.path`, `AmendWorkflow.path`, `SaveWorkflow.script_path`,
// `EvalWorkflowSnippet.path`). They are shared not to save a few lines: both must give the same answer to "which document is this"
// The answer; otherwise, the same draft created by Create. The definition of "save the data blocks": start saving from the first line of the original text.
// A note on the script: the fragmentation is only discovered once the user saves the draft as defined.
//
// Read once, and only once: what is read is then handed to the hook, the confirmation window and the handler (`resolveInput` of the contract,
// After approval, further modification of the document will not change what will be implemented.

import { readFile } from "node:fs/promises";
import path from "node:path";
import type { SavedWorkflowMeta } from "@orvlet/contracts";
import { SAVED_WORKFLOW_SENTINEL, parseSavedWorkflow } from "./saved-workflows/index.js";
import { describeWorkflowScriptPath } from "./workflow-script-path.js";

/** The successfully read script document. */
interface WorkflowScriptFile {
  /** The full path (what journal and model each need: the former saves it, the latter shows it {@link described}). */
  path: string;
  /** The path to show on the model is the relative path under the workspace, or the absolute path. */
  described: string;
  /** The original document, in bytes. */
  source: string;
  /** The part to implement / save: when there is a metadata block it is the original text; when there is none it is the whole file. */
  script: string;
  /** An explanation of the metadata block; absent when there is no block. */
  meta?: SavedWorkflowMeta;
  /** Number of lines before the original text (0 when there are no blocks); add it when diagnostics are reported against the document. */
  bodyLineOffset: number;
}

type WorkflowScriptFileResult =
  | { ok: true; file: WorkflowScriptFile }
  | { ok: false; message: string };

/**
 * The relative path is parsed by the session work directory, the absolute path is one — and `Read` the rules of the same path
 * (core/src/tool/path-policy.ts of `resolveWorkspacePath`).
 *
 * This is not going here helper: It requires one `workspaceRoot`, while `resolveInput` The upper text
 * (`ToolInputResolutionContext`)It is intentionally narrow to only `workingDirectory`. The two are `operation: "read"`
 * The behavior was the same — the function does not currently block paths other than workspace. Only makes the same one resolve/normalize.
 */
function resolveWorkflowScriptFilePath(cwd: string, inputPath: string): string {
  return path.isAbsolute(inputPath) ? path.normalize(inputPath) : path.resolve(cwd, inputPath);
}

/**
 * Read a script file. not read out, or the metadata block is broken, all back **the name of the document** structured failure document — not a name
 * The model will only think that he just wrote something wrong and then try it again.
 *
 * `parseFrontmatter: false` used `EvalWorkflowSnippet`: Parts are not saved to define that set of words, the entire file
 * The code, a part of it `/* orvlet-workflow` The beginning of the piece should also not be considered as a declaration block.
 */
export async function readWorkflowScriptFile(options: {
  cwd: string;
  inputPath: string;
  parseFrontmatter?: boolean;
}): Promise<WorkflowScriptFileResult> {
  const absolute = resolveWorkflowScriptFilePath(options.cwd, options.inputPath);
  const described = describeWorkflowScriptPath(absolute, options.cwd);

  let source: string;
  try {
    source = await readFile(absolute, "utf8");
  } catch (error) {
    return {
      ok: false,
      message: `The workflow script file ${described} could not be read: ${describeError(error)}. Pass \`path\` for a file that exists, or submit the script inline.`,
    };
  }

  const base = { path: absolute, described, source };
  if (options.parseFrontmatter === false || !startsWithSentinel(source)) {
    return { ok: true, file: { ...base, script: source, bodyLineOffset: 0 } };
  }

  const parsed = parseSavedWorkflow(source);
  if (!parsed.ok) {
    return {
      ok: false,
      message: `The workflow script file ${described} starts with a \`${SAVED_WORKFLOW_SENTINEL}\` metadata block that could not be read (${parsed.reason}): ${parsed.detail}. Fix the block in that file, or remove it and pass the script alone.`,
    };
  }
  return {
    ok: true,
    file: {
      ...base,
      script: parsed.script,
      meta: parsed.meta,
      bodyLineOffset: parsed.bodyLineOffset,
    },
  };
}

/**
 * The first non-air line is not the starting sign. judgment and {@link parseSavedWorkflow} your entrance is consistent — two places right
 * Shared sentinel verification ensures tools and parsers agree on saved workflow format.
 */
function startsWithSentinel(source: string): boolean {
  for (const line of source.split("\n")) {
    if (line.trim() === "") continue;
    return line.trim() === SAVED_WORKFLOW_SENTINEL;
  }
  return false;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
