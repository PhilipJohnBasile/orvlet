// Local Host side of the in-place edit agent tools (specs/google-workspace-in-place-edit.md, row
// 1657): read a selection, build and keep proposals per task, describe one for the approval card and
// apply only the proposal the user approved. Proposals stay in Host memory; the model sees digests.
import {
  GOOGLE_A1_RANGE_PATTERN,
  googleFileKindFromMimeType,
  type GoogleWorkspaceFileAccess,
  type GoogleEditDiffLine,
  type GoogleEditProposalSummary,
  type GoogleEditReadResult,
  type OrvletGoogleWorkspaceEditParams,
  type OrvletGoogleWorkspaceEditResponse,
} from "@orvlet/shared";
import {
  GoogleEditError,
  applyApprovedGoogleEdit,
  parseGoogleFileReference,
  proposeDocEdits,
  proposeSheetEdits,
  proposeSlidesEdits,
  readDocSelection,
  readGoogleFileMetadata,
  readSheetSelection,
  readSlidesSelection,
  type DocSelection,
  type GoogleEditProposal,
  type GoogleEditTransport,
  type SheetSelection,
  type SlidesSelection,
} from "./googleWorkspaceEdit.js";
import { GoogleAuthError } from "./googleWorkspaceOAuth.js";

export const GOOGLE_EDIT_PROPOSALS_PER_TASK = 20;
const MAX_TASKS = 100;
const MAX_ITEM_TEXT = 65_536;
const MAX_ITEMS = 5_000;

interface StoredProposal {
  proposal: GoogleEditProposal;
  summary: GoogleEditProposalSummary;
}

type Failure = Extract<OrvletGoogleWorkspaceEditResponse, { ok: false }>;
type SelectionParams = Extract<OrvletGoogleWorkspaceEditParams, { action: "read" | "propose" }>;
type Selection = DocSelection | SheetSelection | SlidesSelection;

const fail = (code: Failure["code"], errorMessage: string): Failure => ({ ok: false, code, errorMessage: errorMessage.slice(0, 2_000) });

const SUPERSEDED =
  "This proposal is not current: it was replaced by a newer proposal for the same file, already applied, or made in another task. Nothing was changed. Propose the edit again.";

/** Maps a failure of a Google request to the tool's answer; never a token or a response body. */
export function googleEditFailure(error: unknown): Failure {
  if (error instanceof GoogleEditError) {
    switch (error.code) {
      case "pickerNeeded":
      case "notFound":
        return fail("pickerNeeded", error.message);
      case "unauthorized":
        return fail("signInNeeded", error.message);
      case "readbackMismatch":
        return fail("http", error.message);
      default:
        return fail(error.code, error.message);
    }
  }
  if (error instanceof GoogleAuthError) {
    if (error.code === "signInNeeded") return fail("signInNeeded", error.message);
    return fail(/offline/iu.test(error.message) ? "offline" : "network", error.message);
  }
  return fail("network", "Google could not be reached. Nothing was retried.");
}

/** The composer menu's access check: the Drive name and type, or why Orvlet cannot open the file yet. */
export async function checkGoogleFileAccess(transport: GoogleEditTransport, fileId: string): Promise<GoogleWorkspaceFileAccess> {
  try {
    const metadata = await readGoogleFileMetadata(transport, fileId);
    const kind = googleFileKindFromMimeType(metadata.mimeType);
    if (!kind) return { ok: false, code: "invalid", message: "This file is not a Google Docs, Sheets or Slides file." };
    return { ok: true, fileId, kind, name: metadata.name };
  } catch (error) {
    const failure = googleEditFailure(error);
    const code = failure.code === "pickerNeeded" ? "pickerNeeded" : failure.code === "offline" ? "offline" : "unavailable";
    return { ok: false, code, message: failure.errorMessage };
  }
}

function clip(text: string): { text: string; clipped: boolean } {
  return text.length > MAX_ITEM_TEXT ? { text: text.slice(0, MAX_ITEM_TEXT), clipped: true } : { text, clipped: false };
}

function checkRange(range: { from: number; to: number } | undefined, label: string): void {
  if (range && range.from > range.to) throw new GoogleEditError("invalid", `The first ${label} must not come after the last.`);
}

async function readSelection(transport: GoogleEditTransport, params: SelectionParams): Promise<{ selection: Selection; title: string }> {
  const reference = parseGoogleFileReference(params.file);
  if (reference.kind === "document") {
    if (params.range || params.slides) throw new GoogleEditError("invalid", "A Google Doc selection is a paragraph range (paragraphs from/to).");
    checkRange(params.paragraphs, "paragraph");
    const selection = await readDocSelection(
      transport,
      reference.fileId,
      params.paragraphs ? { from: params.paragraphs.from - 1, to: params.paragraphs.to - 1 } : undefined,
    );
    return { selection, title: selection.title };
  }
  if (reference.kind === "spreadsheet") {
    if (params.paragraphs || params.slides) throw new GoogleEditError("invalid", "A Google Sheet selection is an A1 range.");
    if (!params.range || !GOOGLE_A1_RANGE_PATTERN.test(params.range)) throw new GoogleEditError("invalid", "Enter an A1 range such as Sheet1!A1:C10.");
    const metadata = await readGoogleFileMetadata(transport, reference.fileId);
    const selection = await readSheetSelection(transport, reference.fileId, params.range);
    return { selection, title: metadata.name };
  }
  if (params.paragraphs || params.range) throw new GoogleEditError("invalid", "A Google Slides selection is a slide range (slides from/to).");
  checkRange(params.slides, "slide");
  const selection = await readSlidesSelection(
    transport,
    reference.fileId,
    params.slides ? { from: params.slides.from - 1, to: params.slides.to - 1 } : undefined,
  );
  return { selection, title: selection.title };
}

function describeSelection(selection: Selection, title: string): GoogleEditReadResult {
  let truncated = false;
  const item = (location: string, raw: string, extra: { paragraph?: number; objectId?: string } = {}) => {
    const { text, clipped } = clip(raw);
    truncated ||= clipped;
    return { location, text, ...extra };
  };
  if (selection.kind === "document") {
    const items = selection.paragraphs.map((paragraph) => item(`Paragraph ${paragraph.paragraph + 1}`, paragraph.text, { paragraph: paragraph.paragraph + 1 }));
    if (items.length > MAX_ITEMS) truncated = true;
    return { kind: "document", fileId: selection.fileId, title, revision: selection.revisionId, items: items.slice(0, MAX_ITEMS), ...(truncated ? { truncated } : {}) };
  }
  if (selection.kind === "presentation") {
    const items = selection.shapes.map((shape) => item(`Slide ${shape.slide + 1} · ${shape.objectId}`, shape.text, { objectId: shape.objectId }));
    if (items.length > MAX_ITEMS) truncated = true;
    return { kind: "presentation", fileId: selection.fileId, title, revision: selection.revisionId, items: items.slice(0, MAX_ITEMS), ...(truncated ? { truncated } : {}) };
  }
  const cells = selection.values.reduce((total, row) => total + row.length, 0);
  if (cells > MAX_ITEMS) truncated = true;
  const values = cells > MAX_ITEMS ? [] : selection.values.map((row) => row.map((cell) => clip(cell).text));
  return { kind: "spreadsheet", fileId: selection.fileId, title, revision: selection.version, range: selection.range, values, items: [], ...(truncated ? { truncated } : {}) };
}

function proposeFor(selection: Selection, edits: Extract<OrvletGoogleWorkspaceEditParams, { action: "propose" }>["edits"]): GoogleEditProposal {
  if (selection.kind === "document") {
    if (!edits.paragraphs || edits.values || edits.shapes) throw new GoogleEditError("invalid", "For a Google Doc, give `paragraphs` edits: [{ paragraph, text }].");
    return proposeDocEdits(selection, edits.paragraphs.map((edit) => ({ paragraph: edit.paragraph - 1, text: edit.text })));
  }
  if (selection.kind === "spreadsheet") {
    if (!edits.values || edits.paragraphs || edits.shapes) throw new GoogleEditError("invalid", "For a Google Sheet, give `values`: the rows of the selected range.");
    return proposeSheetEdits(selection, edits.values);
  }
  if (!edits.shapes || edits.paragraphs || edits.values) throw new GoogleEditError("invalid", "For Google Slides, give `shapes` edits: [{ objectId, text }].");
  return proposeSlidesEdits(selection, edits.shapes);
}

const sameDiff = (left: readonly GoogleEditDiffLine[], right: readonly GoogleEditDiffLine[]) =>
  left.length === right.length && left.every((line, index) => line.location === right[index]!.location && line.before === right[index]!.before && line.after === right[index]!.after);

export interface GoogleEditHost {
  handle(params: OrvletGoogleWorkspaceEditParams, context: { transport: GoogleEditTransport; identity: string }): Promise<OrvletGoogleWorkspaceEditResponse>;
  /** For tests and diagnostics: the digests a task holds. */
  heldDigests(sessionId: string): string[];
}

export function createGoogleEditHost(): GoogleEditHost {
  // sessionId -> digest -> proposal (insertion order = age).
  const tasks = new Map<string, Map<string, StoredProposal>>();

  function store(sessionId: string, stored: StoredProposal): void {
    let held = tasks.get(sessionId);
    if (!held) {
      held = new Map();
      tasks.set(sessionId, held);
      while (tasks.size > MAX_TASKS) tasks.delete(tasks.keys().next().value!);
    }
    // A newer proposal for the same file replaces the earlier one: its approval can no longer apply.
    for (const [digest, existing] of held) if (existing.summary.fileId === stored.summary.fileId) held.delete(digest);
    held.set(stored.summary.proposalDigest, stored);
    while (held.size > GOOGLE_EDIT_PROPOSALS_PER_TASK) held.delete(held.keys().next().value!);
  }

  return {
    heldDigests: (sessionId) => [...(tasks.get(sessionId)?.keys() ?? [])],
    async handle(params, { transport, identity }) {
      try {
        if (params.action === "read") {
          const { selection, title } = await readSelection(transport, params);
          return { ok: true, action: "read", read: describeSelection(selection, title) };
        }
        if (params.action === "propose") {
          const { selection, title } = await readSelection(transport, params);
          const proposal = proposeFor(selection, params.edits);
          const summary: GoogleEditProposalSummary = {
            proposalDigest: proposal.digest,
            kind: proposal.kind,
            fileId: proposal.fileId,
            title: title.slice(0, 500),
            account: identity,
            basedOn: proposal.basedOn,
            diff: proposal.diff,
          };
          store(params.sessionId, { proposal, summary });
          return { ok: true, action: "propose", proposal: summary };
        }
        const held = tasks.get(params.sessionId)?.get(params.proposalDigest);
        if (!held) return fail("superseded", SUPERSEDED);
        if (params.action === "describe") return { ok: true, action: "describe", proposal: held.summary };
        if (!sameDiff(params.shownDiff, held.proposal.diff)) {
          return fail("notApproved", "The approved changes are not the ones this proposal makes. Nothing was changed.");
        }
        if (held.summary.account !== identity) {
          return fail("notApproved", `The proposal was made for ${held.summary.account}, but Google is now connected as ${identity}. Nothing was changed.`);
        }
        // One approval, one write: the proposal is used up whether the write succeeds or not.
        tasks.get(params.sessionId)?.delete(params.proposalDigest);
        const applied = await applyApprovedGoogleEdit(transport, held.proposal, { proposalDigest: params.proposalDigest });
        return { ok: true, action: "apply", applied };
      } catch (error) {
        return googleEditFailure(error);
      }
    },
  };
}
