// ============================================================
// Artifacts published on the executor side ( boundary B of executeArtifactPublish)
// ============================================================
// ⚠ Terminology: in this document "artifact" always means the **user-facing**
// product**: the bytes the script delivers to the **user** via `artifact.file` / `artifact.markdown`; not the in-engine
// artifact (`RunSettlement.artifact`, the top of the return value of `serializeWorkflowArtifact`, i.e. the one handed to
// the **model**). This document does not touch the latter.
//
// Same dividing line as workflow-world-read.ts: the driver (workflow-driver.ts) handles the actor session and
// turn set — the half that turns one call of `(op, id, path | content, opts)` into a real **byte copy**,
// and does not touch the session, the model, or the journal. Four things happen here, and only here:
//   1. **Validation of real opts**. The engine guarantees `id` and payload are non-empty strings (runtime guard),
//      `opts` is the script's third layer — "a title is the way", the discipline and
//      `worldReadStringArgs` is the same: fail loudly, never force it with `String(...)`.
//   2. **Path resolution and boundary checks**. It reuses the world-read one (`resolveWithinWorkspace`),
//      plus an added realpath check; see {@link resolveWorkspaceFile}.
//   3. **The maximum execution**. The package is in a package (`ARTIFACT_CAPS`), It is done here, because only this side can be read
//      The limit; the excess **refusing to stop** (and world-read same house
//      policy — one was silently cut off PDF
//      It is a bad delivery, and a nomination limit refusal is a script that can be rewrite its contract).
//   4. **Writing tool-artifact store**, and take store The return is one percent `ArtifactVersionRecord`.
//
// Rejection is structured `WorkflowError`(The error code: ArtifactSourceMissing /
// ArtifactPathOutsideWorkspace / ArtifactTooLarge / ArtifactStoreUnavailable), Because of the content members
// In the script is one `catch` of promise — the door control
// `try { await artifact.file(…) } catch { … }`
// The prerequisite is that those refusal reached the script.

import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import {
  isFileSystemPortError,
  type FileSystemPort,
  type FileSystemReadBytesResult,
  type SessionId,
  type ToolArtifactStorePort,
  type ToolArtifactWriteResult,
} from "@orvlet/contracts";
import {
  ARTIFACT_CAPS,
  ARTIFACT_ID_PATTERN,
  WorkflowError,
  type ArtifactPublishRequest,
  type ArtifactVersionRecord,
} from "@orvlet/dynamic-workflow";
import { resolveWithinWorkspace, toWorkspaceRelative } from "./workflow-world-read.js";

/** Ports and reference catalogues required for the product publishing ( driver deps One group, with {@link WorldReadDeps}). */
interface ArtifactPublishDeps {
  /** Read the file system port used by the byte of the published file. */
  readonly fileSystemPort: FileSystemPort;
  /** Routes of analysis and relative ratio ( workspace The root). */
  readonly cwd: string;
  /**
   * The point of the bits.**Optional**: pure replay / fake No installation store.
   * Members in the absence `ArtifactStoreUnavailable` rejected loudly —
   * not the silence downward
   * "An empty product has been released, and it is not a return to writing workspace.
   */
  readonly artifactStore?: ToolArtifactStorePort;
  /**
   * store Writing Session Fields = this run of**Father Session**. and `artifactStore`
   * The appearance: store Each session is recorded (`orvlet-artifact://<session>/<id>`), No session id
   * It is not possible to write a record that can be read back a day later. both are present until they are set up with the ability to publish, lack one
   * `ArtifactStoreUnavailable` (lack of store “this installation is not
   * stored,” lack id is link error — both are right
   * The script is the same thing: this publication cannot, and must be loud).
   */
  readonly parentSessionId?: SessionId;
}

/**
 * Execution One Content Products Published: Test Form → confirm store presented → Read the document (documents read) / markdown The original)→
 * Writing store → The record is recorded.
 *
 * The order is not arbitrary:**First form and again store, The Last IO**. The shape test is the cheapest and has nothing to do with the installation; store when the absence
 * One time reading is a white work, worse is that it will use one `ArtifactSourceMissing` Discover the real cause
 * ("This installation is not stored at all.”
 */
export async function executeArtifactPublish(
  deps: ArtifactPublishDeps,
  request: ArtifactPublishRequest,
): Promise<ArtifactVersionRecord> {
  assertArtifactId(request);
  const opts = artifactPublishOptions(request);
  const store = requireArtifactStore(deps, request);
  const payload =
    request.op === "file"
      ? await readFilePayload(deps, request, opts)
      : markdownPayload(request);
  const written = await writePayload(store, request, payload);
  return {
    id: request.id,
    kind: request.op,
    version: request.version,
    ...(opts.title === undefined ? {} : { title: opts.title }),
    ...(opts.description === undefined ? {} : { description: opts.description }),
    // contentType take**Local calculations**The one not the one store the receipt: extension table + `opts.contentType`
    // covering the common determination of the content type, UI In this string switch The Division; to store It is the one (the one)
    // It becomes authority, which will make a division result dependent on the store to realize.
    contentType: payload.contentType,
    // bytes / uri take store Reply to: That is**Really falling in store that part**, It is also the one that was read later.
    bytes: written.bytes,
    uri: written.uri,
    ...(payload.kind === "binary" ? { sourcePath: payload.sourcePath } : {}),
    // The engine has no clock (pure core, replayable), so the release time is filled on this side. The release time is mandatory for Field.
    publishedAt: Date.now(),
  };
}

// ——————————————————————————————— Internal: option shapes ———————————————————————————————

/** Tested by `opts`(facade of `ArtifactOptions` / `ArtifactFileOptions`). */
interface ArtifactPublishOptions {
  title?: string;
  description?: string;
  /** only `file` Read it: markdown by HEN `text/markdown`. */
  contentType?: string;
}

/**
 * Artifact id compile-time literal diagnostics (analysis) is the right gate; the engine again blocks "must be unlucky
 * string." — it is a re-check of character set and length, because
 * **only this side's id is the key**: it enters store's
 * `toolCallId`, finally becoming part of the file name. An illegal id here may be surrounded by compilation;
 * use `DriverError`, not an `Artifact*` code; let those codes only indicate their own thing.
 */
function assertArtifactId(request: ArtifactPublishRequest): void {
  const { id } = request;
  if (id.length > ARTIFACT_CAPS.maxIdLength || !ARTIFACT_ID_PATTERN.test(id)) {
    throw new WorkflowError(
      "DriverError",
      `artifact.${request.op}: id '${id}' is not a valid artifact id. Use at most ` +
        `${ARTIFACT_CAPS.maxIdLength} characters from [A-Za-z0-9_.-].`,
    );
  }
}

/**
 * Remove and test the script `opts`. Three rules and {@link worldRunArgs} The same source:
 *   1. The legal absence (`opts?`), Participation must be an option object (not a group, not a group) null).
 *   2. The key of knowledge is tested by type and upper limit, **never to
 *      turn** — one was `String(undefined)` becoming
 *      `"undefined"` The title will appear on the card as an ununderstood string rather than a changeable error.
 *   3. Unknown key silence ignores ( facade The type of signature stops them during the compilation period; the run period for them only errors
 *      Transfer a compilation period issue to the operation period).`markdown` The family does not read `contentType`.
 */
function artifactPublishOptions(request: ArtifactPublishRequest): ArtifactPublishOptions {
  const raw = request.opts;
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new WorkflowError(
      "DriverError",
      `artifact.${request.op}: opts must be an options object, got ${describeArg(raw)}. ` +
        `Pass an object or omit the argument.`,
    );
  }
  const bag = raw as { title?: unknown; description?: unknown; contentType?: unknown };
  const title = optionalText(request, "title", bag.title, ARTIFACT_CAPS.maxTitleLength);
  const description = optionalText(
    request,
    "description",
    bag.description,
    ARTIFACT_CAPS.maxDescriptionLength,
  );
  const contentType = request.op === "file" ? optionalContentType(request, bag.contentType) : undefined;
  return {
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(contentType === undefined ? {} : { contentType }),
  };
}

/** Option of an optional limited text ( title / description). Number of characters ( UTF-16 and the number. */
function optionalText(
  request: ArtifactPublishRequest,
  name: string,
  value: unknown,
  max: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new WorkflowError(
      "DriverError",
      `artifact.${request.op}: opts.${name} must be a string, got ${describeArg(value)}.`,
    );
  }
  if (value.length > max) {
    // Rejection rather than cutting: a title that is cut off in the second half of the sentence is a**It looks normal**The bad delivery, and on the card
    // No place to show"It was captured here".
    throw new WorkflowError(
      "ArtifactTooLarge",
      `artifact.${request.op}: opts.${name} is ${value.length} characters, over the cap of ` +
        `${max}. Shorten it.`,
    );
  }
  return value;
}

/**
 * `opts.contentType` The coverage is required**Not with parameters**Naked MIME (`type/subtype`): This string
 * The consumer is UI A precise division (`text/markdown` go to markdown The card,`application/pdf` go to pdf The card,
 * Handles MIME type variations like `text/markdown; charset=utf-8` so preview cards render correctly.
 */
function optionalContentType(request: ArtifactPublishRequest, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new WorkflowError(
      "DriverError",
      `artifact.file: opts.contentType must be a string, got ${describeArg(value)}.`,
    );
  }
  if (!CONTENT_TYPE_PATTERN.test(value)) {
    throw new WorkflowError(
      "DriverError",
      `artifact.file: opts.contentType '${value}' is not a bare MIME type such as ` +
        `'application/pdf'. Drop any parameters ('; charset=...'); the viewer dispatches on ` +
        `the exact string.`,
    );
  }
  return value;
}

// ——————————————————————————————— Internal: payload dispatch ———————————————————————————————

/** to write store One of the contents.`file` Go to the secondary writing,`markdown` Go to text writing. */
type ArtifactPayload =
  | {
      readonly kind: "binary";
      readonly bytes: Uint8Array;
      readonly contentType: string;
      /** Extension of the name of the file ( store Re-read the type by file name, so make sure). */
      readonly extension?: string;
      /** Workspace relative original path (outwards) + "Show in workspace.” */
      readonly sourcePath: string;
    }
  | { readonly kind: "text"; readonly text: string; readonly contentType: "text/markdown" };

/**
 * `artifact.file(id, path, opts)`: Analysis of path → Read the book ( cap+1 and detection)→ determined contentType.
 */
async function readFilePayload(
  deps: ArtifactPublishDeps,
  request: ArtifactPublishRequest,
  opts: ArtifactPublishOptions,
): Promise<ArtifactPayload> {
  const given = request.path;
  if (typeof given !== "string" || given === "") {
    // The engine has been tested payload It is a string; the empty string may only come from connection errors.
    throw new WorkflowError(
      "DriverError",
      `artifact.file: path must be a non-empty string, got ${describeArg(given)}. Pass the ` +
        `workspace-relative path the subagent wrote.`,
    );
  }
  const { real, relative } = await resolveWorkspaceFile(deps, given);
  const bytes = await readCappedBytes(deps, given, real);
  const extension = fileExtension(real);
  return {
    kind: "binary",
    bytes,
    contentType:
      opts.contentType ??
      (extension === undefined ? undefined : EXTENSION_CONTENT_TYPES[extension]) ??
      // Not included in the extension list = Don’t guess (not to do) magic bytes The smell detector). UI According to “Download” / Workspace
      // Show a card instead of rendering a piece of something it does not understand.
      "application/octet-stream",
    ...(extension === undefined ? {} : { extension }),
    sourcePath: relative,
  };
}

/**
 * Give the script**Workspace relative**The path is analyzed into a readable real path and twice judged over the boundaries.
 *
 * The first time the word ({@link resolveWithinWorkspace}, and `files.read` The same judgment; the second time
 * realpath afterward — **symbol links cross the boundaries according to
 * the real path after analysis**. The world read
 * That side intentionally only do the word test (the byte read is the value the script itself sees, the cross-border or no script itself is responsible),
 * This page cannot be copied: Publish the byte**Trapped in a permanent store and faced before the user**, A soft chain can
 * `~/.ssh/id_rsa` This re-examination is the unchanged point in the end of the writing.
 *
 * `cwd` I want myself realpath: macOS on `/tmp` It is `/private/tmp` The soft chain, if not the same, workspace
 * Each document shall be judged as crossing the boundaries.
 */
async function resolveWorkspaceFile(
  deps: ArtifactPublishDeps,
  given: string,
): Promise<{ real: string; relative: string }> {
  const resolved = resolveWithinWorkspace(deps.cwd, given);
  if (resolved === undefined) throw outsideWorkspace(given);
  // Where to use is**The path the script gives**(After that, no realpath: Show workspace on the card
  // It refers to the location that the user recognizes, and not to the downpoint of the softchain.
  const relative = toWorkspaceRelative(deps.cwd, resolved);

  let realCwd: string;
  let real: string;
  try {
    realCwd = await realpath(deps.cwd);
  } catch (cause) {
    throw new WorkflowError(
      "DriverError",
      `artifact.file: cannot resolve the workspace root '${deps.cwd}': ${errorText(cause)}`,
      { cause },
    );
  }
  try {
    real = await realpath(resolved);
  } catch (cause) {
    // ENOENT (There is no way here: There is no road here"Going to a non-existent soft chain target"It is the same thing.
    throw sourceMissing(given, cause);
  }
  if (resolveWithinWorkspace(realCwd, real) === undefined) throw outsideWorkspace(given);
  return { real, relative };
}

/**
 * Read the book,**cap+1 Detection**: The port `maxBytes` is"exceeding `too_large`, Do not cut", So take cap+1
 * The time,"rightly cap byth"(Release and"More than cap"(Refusal) can be distinguished, and the worst is to read only one byte.
 * and `files.grep` / `git.diff` the same common law.
 */
async function readCappedBytes(
  deps: ArtifactPublishDeps,
  given: string,
  path: string,
): Promise<Uint8Array> {
  const cap = ARTIFACT_CAPS.maxFileBytes;
  let result: FileSystemReadBytesResult;
  try {
    result = await deps.fileSystemPort.readBinaryFile({ path, maxBytes: cap + 1 });
  } catch (cause) {
    if (isFileSystemPortError(cause)) {
      if (cause.code === "too_large") throw tooLarge(given, cap);
      // not_found / is_directory / not_file All of"There is no ordinary file to be published".
      if (cause.code === "not_found" || cause.code === "is_directory" || cause.code === "not_file") {
        throw sourceMissing(given, cause);
      }
    }
    throw new WorkflowError(
      "DriverError",
      `artifact.file: failed to read '${given}': ${errorText(cause)}`,
      { cause },
    );
  }
  if (result.content.byteLength > cap) throw tooLarge(given, cap);
  return result.content;
}

/** `artifact.markdown(id, content, opts)`: The original text UTF-8 Extraterrestrial rejection. */
function markdownPayload(request: ArtifactPublishRequest): ArtifactPayload {
  const content = request.content;
  if (typeof content !== "string") {
    throw new WorkflowError(
      "DriverError",
      `artifact.markdown: content must be a string, got ${describeArg(content)}.`,
    );
  }
  const bytes = Buffer.byteLength(content, "utf8");
  const cap = ARTIFACT_CAPS.maxMarkdownBytes;
  if (bytes > cap) {
    throw new WorkflowError(
      "ArtifactTooLarge",
      `artifact.markdown: content is ${bytes} bytes, over the cap of ${cap} bytes. Shorten ` +
        `it, or write the long content to a workspace file and publish it with artifact.file.`,
    );
  }
  return { kind: "text", text: content, contentType: "text/markdown" };
}

// ——————————————————————————————— Internal: store writing ———————————————————————————————

/** Confirmed Available Publication Point: store The body + Session Field (see {@link ArtifactPublishDeps}). */
interface ArtifactStoreTarget {
  readonly store: ToolArtifactStorePort;
  readonly sessionId: SessionId;
}

/**
 * Confirm that this publication has a downpoint, otherwise `ArtifactStoreUnavailable`.**by op Discovered separately**: The document is written in binary
 * (`writeToolResultBinaryArtifact` an optional method on the port), markdown Only a text is written
 * Written store so you can send markdown, no documents — while "not to"
 * it is a rejection of the name, not a refusal PDF when
 * UTF-8 Insert the text channel (it will silently destroy the byte).
 */
function requireArtifactStore(
  deps: ArtifactPublishDeps,
  request: ArtifactPublishRequest,
): ArtifactStoreTarget {
  const store = deps.artifactStore;
  if (store === undefined) {
    throw new WorkflowError(
      "ArtifactStoreUnavailable",
      `artifact.${request.op}: cannot publish "${request.id}" because this assembly has no ` +
        `artifact store.`,
    );
  }
  if (request.op === "file" && store.writeToolResultBinaryArtifact === undefined) {
    throw new WorkflowError(
      "ArtifactStoreUnavailable",
      `artifact.file: cannot publish "${request.id}" because this assembly's artifact store ` +
        `does not support binary writes.`,
    );
  }
  const sessionId = deps.parentSessionId;
  if (sessionId === undefined || sessionId === "") {
    // store I’m here for the session id The absence may only be a connection error (both come together in the production installation)
    // Code: it’s the same thing for the script — this publication has not
    // fallen.
    throw new WorkflowError(
      "ArtifactStoreUnavailable",
      `artifact.${request.op}: cannot publish "${request.id}" because the artifact store has ` +
        `no session scope (parent session id not wired).`,
    );
  }
  return { store, sessionId };
}

/**
 * Writing store. The limits of four parameters are as follows:
 *   - `retention: "project"` — the product must live through the session
 *     (centric cross-session read the product in the operating history).
 *   - `toolName: "CreateWorkflow"` — the publication of the assignment
 *     tool is to start this run of that one.
 *   - `toolCallId: `${runId}:${siteId}@${ordinal}`` — each edition is a
 *     bit, and (run, the site, number of series)
 *     Exactly the only one-signed release (version number by the engine in dispatch Well, the same version is back = The same ordinal).
 *   - `sessionId` = Father session.
 */
async function writePayload(
  target: ArtifactStoreTarget,
  request: ArtifactPublishRequest,
  payload: ArtifactPayload,
): Promise<ToolArtifactWriteResult> {
  const common = {
    sessionId: target.sessionId,
    toolCallId: `${request.runId}:${request.siteId}@${request.ordinal}`,
    toolName: ARTIFACT_TOOL_NAME,
    retention: "project" as const,
  };
  try {
    if (payload.kind === "text") {
      return await target.store.writeToolResultArtifact({
        ...common,
        content: payload.text,
        contentType: payload.contentType,
      });
    }
    // The existence of the binary writing has already been requireArtifactStore I have discovered ( op === "file" The branch).
    const writeBinary = target.store.writeToolResultBinaryArtifact;
    if (writeBinary === undefined) {
      throw new WorkflowError(
        "ArtifactStoreUnavailable",
        `artifact.file: cannot publish "${request.id}" because this assembly's artifact store ` +
          `does not support binary writes.`,
      );
    }
    return await writeBinary.call(target.store, {
      ...common,
      content: payload.bytes,
      contentType: payload.contentType,
      // Extended name with the bits store: When it re-read, it pushes the file name back to the type, losing the extension name is equal to putting a piece of file
      // .xlsx Read to application/octet-stream.
      ...(payload.extension === undefined ? {} : { extension: payload.extension }),
    });
  } catch (cause) {
    if (cause instanceof WorkflowError) throw cause;
    // Write failure (disks full, authority, store The mistake is one time**Specifically**Failure and"no store"not
    // The same thing, so not reuse ArtifactStoreUnavailable: Take the reason text, please journal in
    // failure_json Tell me why.
    throw new WorkflowError(
      "DriverError",
      `artifact.${request.op}: writing "${request.id}" v${request.version} to the artifact ` +
        `store failed: ${errorText(cause)}`,
      { cause },
    );
  }
}

// ——————————————————————————————— Pure helpers ———————————————————————————————

/** The product is store In the assignment tool name: Publishing is `CreateWorkflow` This product is called. */
const ARTIFACT_TOOL_NAME = "CreateWorkflow";

/**
 * Extended Name → MIME. All outside the table `application/octet-stream`:
 * **Do not do a smell detector**(magic bytes The second judgment will be introduced, and the two judgments will later give two answers).
 *
 * Why not reuse core of `inferAttachmentMimeFromPath`: The table service is**Models of entry attachments**,
 * The bottom is `text/plain`(To feed everything like text to the model is the behavior it wants) UI of
 * Division must be "I don’t know it, let me download the card" — the
 * correct value of the same box on both places is exactly the opposite.
 */
const EXTENSION_CONTENT_TYPES: Readonly<Record<string, string>> = {
  csv: "text/csv",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  gif: "image/gif",
  htm: "text/html",
  html: "text/html",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  json: "application/json",
  markdown: "text/markdown",
  md: "text/markdown",
  pdf: "application/pdf",
  png: "image/png",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  svg: "image/svg+xml",
  txt: "text/plain",
  webp: "image/webp",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/** Naked MIME (`type/subtype`, Not with parameters). see {@link optionalContentType} The reason. */
const CONTENT_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;

/**
 * Extended name of the file (small, not point) `[a-z0-9]+`: `archive.tar.gz` take `gz`,
 * `Makefile`, `.gitignore`(It is the beginning with `report.v2 final` No extension names.
 */
function fileExtension(path: string): string | undefined {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return undefined;
  const ext = name.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]+$/.test(ext) ? ext : undefined;
}

function outsideWorkspace(given: string): WorkflowError {
  return new WorkflowError(
    "ArtifactPathOutsideWorkspace",
    `artifact.file: path '${given}' resolves outside the workspace (symlinks are judged by ` +
      `their real path). Only files inside the workspace can be published.`,
  );
}

function sourceMissing(given: string, cause: unknown): WorkflowError {
  return new WorkflowError(
    "ArtifactSourceMissing",
    `artifact.file: '${given}' does not exist or is not a regular file. Confirm the subagent ` +
      `actually wrote it before publishing.`,
    { cause },
  );
}

function tooLarge(given: string, cap: number): WorkflowError {
  return new WorkflowError(
    "ArtifactTooLarge",
    `artifact.file: '${given}' is over the cap of ${cap} bytes. Publish a smaller artifact ` +
      `(a summary, a slice, or a compressed version).`,
  );
}

/** A brief description of the form (only for the error message, not to reflect the full content). */
function describeArg(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/** A single line of text of arbitrary throwing (for the use of error). */
function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
