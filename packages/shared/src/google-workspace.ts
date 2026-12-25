// Google Docs and Slides export: Host service types and the agent reverse request
// (specs/google-docs-slides-export.md, "Host wiring").
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

export const GOOGLE_WORKSPACE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const GOOGLE_WORKSPACE_CLIENT_SECRET_KEY = "google-workspace:client-secret";
export const GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY = "google-workspace:refresh-token";
export const GOOGLE_WORKSPACE_CREDENTIAL_PREFIX = "google-workspace:";
export const GOOGLE_WORKSPACE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_WORKSPACE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_WORKSPACE_TEST_BASE_URL_ENV = "ORVLET_GOOGLE_WORKSPACE_TEST_API_BASE_URL";
export const GOOGLE_CLIENT_ID_PATTERN = /^[0-9A-Za-z._-]{8,200}\.apps\.googleusercontent\.com$/u;

export const GOOGLE_WORKSPACE_EXPORT_METHOD = "interaction/googleWorkspaceExport";
export const GOOGLE_WORKSPACE_DESCRIBE_METHOD = "interaction/googleWorkspaceDescribe";

/** What the Host shows in Settings; never a secret. */
export interface GoogleWorkspaceState {
  clientId?: string;
  hasClientSecret: boolean;
  /** The Google account the refresh token belongs to (Drive `about`), when signed in. */
  identity?: string;
  signedIn: boolean;
  /** "Sign in again": the grant was revoked or expired. */
  signInNeeded: boolean;
  signInPending: boolean;
  /** The last sign-in or export failure, already free of secrets. */
  lastError?: string;
  /** Google Picker (specs/google-workspace-in-place-edit.md): the user's Cloud project number. */
  pickerAppId?: string;
  /** The Picker developer key is in the credential store (never read back). */
  hasPickerKey?: boolean;
  filePickPending?: boolean;
  /** Files the user picked with Google's Picker, newest first (at most 20). */
  pickedFiles?: GoogleWorkspacePickedFile[];
}

/** Shown before anything is contacted. */
export interface GoogleWorkspaceConsent {
  clientId: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  scopes: { scope: string; description: string }[];
  redirectDescription: string;
  /** True when a loopback test base URL replaces Google (no system browser opens). */
  testSeam: boolean;
}

export interface GoogleWorkspaceSignInStart {
  authUrl: string;
  /** True when the Host already completed the browser step itself (test seam); do not open `authUrl`. */
  followed: boolean;
}

export const googleWorkspaceClientInputSchema = z
  .object({
    clientId: z.string().trim().regex(GOOGLE_CLIENT_ID_PATTERN, "The client ID must end in .apps.googleusercontent.com."),
    /** Absent: keep the saved secret. */
    clientSecret: z.string().min(8).max(512).optional(),
  })
  .strict();
export type GoogleWorkspaceClientInput = z.infer<typeof googleWorkspaceClientInputSchema>;

// ── Agent → Host ──

export const googleWorkspaceFolderIdSchema = z.string().regex(/^[A-Za-z0-9_-]{5,128}$/u, "A Drive folder id is letters, digits, - and _.");

export const orvletGoogleWorkspaceExportParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace binding; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    kind: z.enum(["document", "deck"]),
    /** Validated by the Host against the document or deck schema. */
    content: z.unknown(),
    folderId: googleWorkspaceFolderIdSchema.optional(),
    /** Caller-chosen idempotency key; the Host derives one from the session and content when absent. */
    exportRequestId: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/u).optional(),
    acknowledgeUncertain: z.boolean().optional(),
  })
  .strict();
export type OrvletGoogleWorkspaceExportParams = z.infer<typeof orvletGoogleWorkspaceExportParamsSchema>;

export const orvletGoogleWorkspaceDescribeParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    workspace: orvletWorkspaceRefSchema,
  })
  .strict();
export type OrvletGoogleWorkspaceDescribeParams = z.infer<typeof orvletGoogleWorkspaceDescribeParamsSchema>;

export const GOOGLE_WORKSPACE_FAILURE_CODES = ["notConnected", "signInNeeded", "offline", "workspace", "unavailable", "journal", "network"] as const;

export const orvletGoogleWorkspaceDescribeResponseSchema = z.union([
  z.object({ ok: z.literal(true), identity: z.string().min(1).max(320) }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(GOOGLE_WORKSPACE_FAILURE_CODES), errorMessage: z.string() }).strict(),
]);
export type OrvletGoogleWorkspaceDescribeResponse = z.infer<typeof orvletGoogleWorkspaceDescribeResponseSchema>;

export const GOOGLE_WORKSPACE_RESULT_STATUSES = [
  "verified",
  "inProgress",
  "uncertain",
  "failed",
  "accountMismatch",
  "incomplete",
  "invalid",
  "requestReused",
] as const;

export const orvletGoogleWorkspaceExportResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      status: z.enum(GOOGLE_WORKSPACE_RESULT_STATUSES),
      message: z.string(),
      identity: z.string().optional(),
      remoteId: z.string().optional(),
      url: z.string().optional(),
      mismatches: z.array(z.string()).max(50).optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      code: z.enum(GOOGLE_WORKSPACE_FAILURE_CODES),
      errorMessage: z.string(),
    })
    .strict(),
]);
export type OrvletGoogleWorkspaceExportResponse = z.infer<typeof orvletGoogleWorkspaceExportResponseSchema>;

// ── In-place edits (specs/google-workspace-in-place-edit.md, ledger row 1657) ──

export * from "./google-workspace-edit-reference.js";

export const GOOGLE_WORKSPACE_PICKER_KEY = "google-workspace:picker-developer-key";
export const GOOGLE_WORKSPACE_EDIT_METHOD = "interaction/googleWorkspaceEdit";
/** A Cloud project number (the Picker `appId`). */
export const GOOGLE_PICKER_APP_ID_PATTERN = /^\d{6,20}$/u;

export const googleWorkspacePickerInputSchema = z
  .object({
    appId: z.string().trim().regex(GOOGLE_PICKER_APP_ID_PATTERN, "The project number is digits only (Google Cloud console > project settings)."),
    /** Absent: keep the saved key. */
    developerKey: z.string().trim().regex(/^[A-Za-z0-9_-]{20,200}$/u, "Paste the browser API key of the same Google Cloud project.").optional(),
  })
  .strict();
export type GoogleWorkspacePickerInput = z.infer<typeof googleWorkspacePickerInputSchema>;

export interface GoogleWorkspacePickedFile {
  fileId: string;
  kind: "document" | "spreadsheet" | "presentation";
  name: string;
  pickedAt: number;
}

export interface GoogleWorkspaceFilePickStart {
  pickUrl: string;
  /** True when the Host already completed the Picker step itself (test seam); do not open `pickUrl`. */
  followed: boolean;
}

export type GoogleWorkspaceFileAccess =
  | { ok: true; fileId: string; kind: "document" | "spreadsheet" | "presentation"; name: string }
  | { ok: false; code: "invalid" | "pickerNeeded" | "notConnected" | "offline" | "unavailable"; message: string };

const editSelectionShape = {
  /** A docs.google.com link or `document:<id>` / `spreadsheet:<id>` / `presentation:<id>`. */
  file: z.string().trim().min(10).max(2_000),
  /** Docs: 1-based paragraph numbers. */
  paragraphs: z.object({ from: z.number().int().min(1).max(100_000), to: z.number().int().min(1).max(100_000) }).strict().optional(),
  /** Sheets: an A1 range such as `Sheet1!A1:C10`. */
  range: z.string().trim().min(2).max(200).optional(),
  /** Slides: 1-based slide numbers. */
  slides: z.object({ from: z.number().int().min(1).max(10_000), to: z.number().int().min(1).max(10_000) }).strict().optional(),
};

const editBase = {
  requestId: z.string().trim().min(1).max(256),
  sessionId: z.string().trim().min(1).max(256),
  workspace: orvletWorkspaceRefSchema,
};

export const googleEditDiffLineSchema = z.object({ location: z.string().max(400), before: z.string().max(70_000), after: z.string().max(70_000) }).strict();
export type GoogleEditDiffLine = z.infer<typeof googleEditDiffLineSchema>;
export const googleEditDigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);

export const orvletGoogleWorkspaceEditParamsSchema = z.discriminatedUnion("action", [
  z.object({ ...editBase, action: z.literal("read"), ...editSelectionShape }).strict(),
  z
    .object({
      ...editBase,
      action: z.literal("propose"),
      ...editSelectionShape,
      edits: z
        .object({
          paragraphs: z.array(z.object({ paragraph: z.number().int().min(1).max(100_000), text: z.string().max(65_536) }).strict()).min(1).max(500).optional(),
          values: z.array(z.array(z.string().max(50_000)).max(1_000)).min(1).max(5_000).optional(),
          shapes: z.array(z.object({ objectId: z.string().min(1).max(200), text: z.string().max(65_536) }).strict()).min(1).max(500).optional(),
        })
        .strict(),
    })
    .strict(),
  z.object({ ...editBase, action: z.literal("describe"), proposalDigest: googleEditDigestSchema }).strict(),
  z
    .object({
      ...editBase,
      action: z.literal("apply"),
      proposalDigest: googleEditDigestSchema,
      /** The diff the approval card showed; the Host applies only when it equals the proposal it holds. */
      shownDiff: z.array(googleEditDiffLineSchema).min(1).max(5_000),
    })
    .strict(),
]);
export type OrvletGoogleWorkspaceEditParams = z.infer<typeof orvletGoogleWorkspaceEditParamsSchema>;

export const GOOGLE_WORKSPACE_EDIT_FAILURE_CODES = [
  ...GOOGLE_WORKSPACE_FAILURE_CODES,
  "invalid",
  "pickerNeeded",
  "stale",
  "http",
  "malformed",
  "notApproved",
  "superseded",
] as const;
export type GoogleWorkspaceEditFailureCode = (typeof GOOGLE_WORKSPACE_EDIT_FAILURE_CODES)[number];


export const googleEditProposalSummarySchema = z
  .object({
    proposalDigest: googleEditDigestSchema,
    kind: z.enum(["document", "spreadsheet", "presentation"]),
    fileId: z.string().min(1).max(200),
    title: z.string().max(500),
    account: z.string().max(320),
    /** The revision (Docs/Slides) or Drive version (Sheets) the proposal was made against. */
    basedOn: z.string().max(400),
    diff: z.array(googleEditDiffLineSchema).min(1).max(5_000),
  })
  .strict();
export type GoogleEditProposalSummary = z.infer<typeof googleEditProposalSummarySchema>;

const selectionItemSchema = z
  .object({
    /** Docs: "Paragraph 2"; Sheets: "A3"; Slides: "Slide 2 · objectId". */
    location: z.string().max(400),
    text: z.string().max(70_000),
    paragraph: z.number().int().optional(),
    objectId: z.string().max(200).optional(),
  })
  .strict();

export const googleEditReadResultSchema = z
  .object({
    kind: z.enum(["document", "spreadsheet", "presentation"]),
    fileId: z.string().min(1).max(200),
    title: z.string().max(500),
    revision: z.string().max(400),
    /** Sheets: the A1 range Google returned; `values` is row-major. */
    range: z.string().max(200).optional(),
    values: z.array(z.array(z.string().max(50_000))).optional(),
    items: z.array(selectionItemSchema).max(5_000),
    truncated: z.boolean().optional(),
  })
  .strict();
export type GoogleEditReadResult = z.infer<typeof googleEditReadResultSchema>;

export const googleEditApplyResultSchema = z.object({ revision: z.string().max(400), readbackMatches: z.boolean() }).strict();

export const orvletGoogleWorkspaceEditResponseSchema = z.union([
  z.object({ ok: z.literal(true), action: z.literal("read"), read: googleEditReadResultSchema }).strict(),
  z.object({ ok: z.literal(true), action: z.enum(["propose", "describe"]), proposal: googleEditProposalSummarySchema }).strict(),
  z.object({ ok: z.literal(true), action: z.literal("apply"), applied: googleEditApplyResultSchema }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(GOOGLE_WORKSPACE_EDIT_FAILURE_CODES), errorMessage: z.string().max(2_000) }).strict(),
]);
export type OrvletGoogleWorkspaceEditResponse = z.infer<typeof orvletGoogleWorkspaceEditResponseSchema>;
