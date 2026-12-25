// Messages that cross a process boundary for account connectors (specs/account-connectors.md):
// the agent's `interaction/accountConnector` request, the account summaries a session's runtime
// preferences carry (never a secret), and the Settings service's requests and answers.
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "../orvlet-protocol-legacy-types.js";
import { accountConnectorKindSchema, accountIdSchema, type AccountConnectorAccount } from "./accounts.js";
import {
  CONTACT_LIMITS,
  contactFormatSchema,
  type ContactExport,
  type ContactImportPreview,
  type ContactImportResult,
} from "./contacts.js";
import {
  ACCOUNT_READ_OPERATIONS,
  ACCOUNT_WRITE_OPERATIONS,
  accountReadRequestSchema,
  accountReadResponseSchema,
  accountWriteRequestSchema,
  accountWriteResponseSchema,
} from "./operations.js";

export const ORVLET_ACCOUNT_CONNECTOR_METHOD = "interaction/accountConnector";

const singleLineText = (value: string) => !/[\r\n\u0000]/u.test(value);
const noControlChars = (value: string) => !/[\u0000-\u001f\u007f]/u.test(value);
const accountRevisionHashSchema = z.string().regex(/^rev_[a-f0-9]{16,64}$/u);

export const orvletAccountConnectorRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace binding; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    account: accountIdSchema,
    /** Optional pinned sender identity verified against the exact account snapshot used for dispatch. */
    expectedSenderIdentity: z
      .string()
      .trim()
      .min(1)
      .max(320)
      .refine((value) => singleLineText(value) && noControlChars(value))
      .optional(),
    /** Optional pinned configuration/credential revision verified against the exact snapshot used for dispatch. */
    expectedRevision: accountRevisionHashSchema.optional(),
    call: z.discriminatedUnion("tool", [
      z.object({ tool: z.literal("read"), request: accountReadRequestSchema }).strict(),
      z.object({ tool: z.literal("write"), request: accountWriteRequestSchema }).strict(),
    ]),
  })
  .strict();
export type OrvletAccountConnectorRequestParams = z.infer<typeof orvletAccountConnectorRequestParamsSchema>;
export const orvletAccountConnectorResponseSchema = z.union([accountReadResponseSchema, accountWriteResponseSchema]);
export type OrvletAccountConnectorResponse = z.infer<typeof orvletAccountConnectorResponseSchema>;

/** What a task may know about an account of its project: names and resources, never a secret. */
export const accountConnectorSummarySchema = z
  .object({
    id: accountIdSchema,
    label: z.string().max(60),
    kind: accountConnectorKindSchema,
    identity: z.string().max(320).optional(),
    /** Actual outgoing sender identity (address, verified OAuth email/UPN, or Slack team / user). */
    senderIdentity: z.string().max(320).optional(),
    /** Non-secret SHA-256 revision of settings, sender identity and credential state. */
    revision: z.string().regex(/^rev_[a-f0-9]{16,64}$/u).optional(),
    /** Mailboxes, channels (`C… #label`) or the root, as the model should name them. */
    resources: z.array(z.string().max(300)).max(60),
    reads: z.array(z.enum(ACCOUNT_READ_OPERATIONS)).max(ACCOUNT_READ_OPERATIONS.length),
    writes: z.array(z.enum(ACCOUNT_WRITE_OPERATIONS)).max(ACCOUNT_WRITE_OPERATIONS.length),
  })
  .strict();
export type AccountConnectorSummary = z.infer<typeof accountConnectorSummarySchema>;
export const accountConnectorsRuntimePreferenceSchema = z.array(accountConnectorSummarySchema).max(50);
export type AccountConnectorsRuntimePreference = z.infer<typeof accountConnectorsRuntimePreferenceSchema>;

// ── Settings (renderer → Host service) ──

export const ACCOUNT_CONNECTOR_STATUSES = ["notChecked", "ready", "rejected", "signInNeeded", "error"] as const;
export type AccountConnectorStatus = (typeof ACCOUNT_CONNECTOR_STATUSES)[number];

/** One account as Settings shows it. */
export interface AccountConnectorView {
  account: AccountConnectorAccount;
  hasSecret: boolean;
  status: AccountConnectorStatus;
  /** The last failure, already redacted. */
  lastError?: string;
  lastCheckedAt?: number;
  /** Microsoft 365 and Google: the sign-in this Host is running or last finished. */
  signIn?: AccountSignInStatus;
}

export interface AccountConnectorsState {
  accounts: AccountConnectorView[];
  /** Why the accounts file could not be used, when it could not. */
  problem?: string;
}

export const accountConnectorsCommandSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("save"),
      /** Absent for a new account. */
      accountId: accountIdSchema.optional(),
      /** `kind`, `label`, `projects` and `settings`; validated as a whole account by the Host. */
      draft: z.record(z.string(), z.unknown()),
      /** The kind's secret fields; absent keeps the saved secret. */
      secret: z.record(z.string(), z.string().max(4_096)).optional(),
    })
    .strict(),
  z.object({ type: z.literal("remove"), accountId: accountIdSchema }).strict(),
  z.object({ type: z.literal("setProject"), accountId: accountIdSchema, project: z.string().min(1).max(4_096), enabled: z.boolean() }).strict(),
  z.object({ type: z.literal("check"), accountId: accountIdSchema }).strict(),
  z
    .object({
      type: z.literal("previewContactImport"),
      accountId: accountIdSchema,
      format: contactFormatSchema,
      /** The file the user chose; UTF-8 text, never executed. */
      content: z.string().max(CONTACT_LIMITS.importFileBytes),
      fileName: z.string().max(260).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("applyContactImport"),
      accountId: accountIdSchema,
      importId: z.string().regex(/^imp-[0-9a-f]{12}$/u),
      /** The explicit approval; no default and no preview is written without it. */
      confirm: z.literal(true),
    })
    .strict(),
  z.object({ type: z.literal("exportContacts"), accountId: accountIdSchema, format: contactFormatSchema }).strict(),
]);
export type AccountConnectorsCommand = z.infer<typeof accountConnectorsCommandSchema>;

export type AccountConnectorsCommandResult =
  | {
      ok: true;
      state: AccountConnectorsState;
      message?: string;
      accountId?: string;
      contactImport?: ContactImportPreview;
      contactImportResult?: ContactImportResult;
      contactExport?: ContactExport;
    }
  | { ok: false; state: AccountConnectorsState; message: string; code?: string };

// ── Microsoft 365 and Google sign-in (row 787) ──

export const OAUTH_ACCOUNT_KINDS = ["microsoft365", "google"] as const;
export type OAuthAccountKind = (typeof OAUTH_ACCOUNT_KINDS)[number];

/** What Settings shows before consent (specs/account-connectors.md, "Before consent"); no request is made to produce it. */
export interface AccountSignInPreview {
  accountId: string;
  kind: OAuthAccountKind;
  clientId: string;
  /** The authorization endpoint the browser will open: the source of the consent page. */
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** Microsoft only. */
  tenant?: string;
  loginHint?: string;
  scopes: Array<{ scope: string; description: string }>;
  /** Where the service sends the browser back: a one-time listener on 127.0.0.1 (the port is chosen when the sign-in starts). */
  redirectUri: string;
}

export type AccountSignInStatus =
  | { state: "idle" }
  | { state: "pending"; authorizeUrl: string; redirectUri: string; startedAt: number; expiresAt: number }
  | { state: "done"; identity: string; at: number }
  | { state: "failed"; message: string; at: number };
