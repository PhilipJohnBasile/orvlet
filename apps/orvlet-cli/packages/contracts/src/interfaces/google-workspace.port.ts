// ExportGoogleWorkspace (specs/google-docs-slides-export.md). The protocol host implements this port
// per session by asking the owning Local Host, which holds the Google sign-in and makes every request.

export type GoogleWorkspaceFailureCode = "notConnected" | "signInNeeded" | "offline" | "workspace" | "unavailable" | "journal" | "network";

export type GoogleWorkspaceDescribeResult =
  | { ok: true; identity: string }
  | { ok: false; code: GoogleWorkspaceFailureCode; message: string };

export type GoogleWorkspaceExportStatus =
  | "verified"
  | "inProgress"
  | "uncertain"
  | "failed"
  | "accountMismatch"
  | "incomplete"
  | "invalid"
  | "requestReused";

export type GoogleWorkspaceExportPortResult =
  | { ok: true; status: GoogleWorkspaceExportStatus; message: string; identity?: string; remoteId?: string; url?: string; mismatches?: string[] }
  | { ok: false; code: GoogleWorkspaceFailureCode; message: string };

// In-place edits (specs/google-workspace-in-place-edit.md). The Host keeps the proposals.
export type GoogleWorkspaceEditFailureCode = GoogleWorkspaceFailureCode | "invalid" | "pickerNeeded" | "stale" | "http" | "malformed" | "notApproved" | "superseded";

export interface GoogleWorkspaceEditSelection {
  file: string;
  paragraphs?: { from: number; to: number };
  range?: string;
  slides?: { from: number; to: number };
}

export interface GoogleWorkspaceEditDiffLine {
  location: string;
  before: string;
  after: string;
}

export interface GoogleWorkspaceEditProposal {
  proposalDigest: string;
  kind: "document" | "spreadsheet" | "presentation";
  fileId: string;
  title: string;
  account: string;
  basedOn: string;
  diff: GoogleWorkspaceEditDiffLine[];
}

export type GoogleWorkspaceEditRequest =
  | ({ action: "read" } & GoogleWorkspaceEditSelection)
  | ({
      action: "propose";
      edits: { paragraphs?: { paragraph: number; text: string }[]; values?: string[][]; shapes?: { objectId: string; text: string }[] };
    } & GoogleWorkspaceEditSelection)
  | { action: "describe"; proposalDigest: string }
  | { action: "apply"; proposalDigest: string; shownDiff: GoogleWorkspaceEditDiffLine[] };

export type GoogleWorkspaceEditPortResult =
  | {
      ok: true;
      action: "read";
      read: {
        kind: "document" | "spreadsheet" | "presentation";
        fileId: string;
        title: string;
        revision: string;
        range?: string;
        values?: string[][];
        items: { location: string; text: string; paragraph?: number; objectId?: string }[];
        truncated?: boolean;
      };
    }
  | { ok: true; action: "propose" | "describe"; proposal: GoogleWorkspaceEditProposal }
  | { ok: true; action: "apply"; applied: { revision: string; readbackMatches: boolean } }
  | { ok: false; code: GoogleWorkspaceEditFailureCode; message: string };

export interface GoogleWorkspacePort {
  /** ReadGoogleSelection / ProposeGoogleEdit / ApplyGoogleEdit; absent on a Host without in-place edits. */
  edit?(input: GoogleWorkspaceEditRequest & { sessionId: string; abortSignal?: AbortSignal }): Promise<GoogleWorkspaceEditPortResult>;
  /** The signed-in Google account, or why there is none. Contacts nothing. */
  describe(input: { sessionId: string; abortSignal?: AbortSignal }): Promise<GoogleWorkspaceDescribeResult>;
  export(input: {
    sessionId: string;
    kind: "document" | "deck";
    content: unknown;
    folderId?: string;
    requestId?: string;
    acknowledgeUncertain?: boolean;
    abortSignal?: AbortSignal;
  }): Promise<GoogleWorkspaceExportPortResult>;
}
