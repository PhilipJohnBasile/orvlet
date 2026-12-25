// Account connector operations (specs/account-connectors.md, "Operations"): the read and write
// requests the agent's AccountRead / AccountWrite tools send to the Host, and the answers with
// provenance. The Host validates every request again before contacting a service.
import { z } from "zod";
import { accountIdSchema, accountConnectorKindSchema, emailAddressSchema, type AccountConnectorKind } from "./accounts.js";
import {
  contactSearchResultSchema,
  contactUpdateRequestSchema,
  contactUpdateResultSchema,
} from "./contacts.js";

export const ACCOUNT_READ_OPERATIONS = ["mail_search", "mail_read", "files_list", "files_read", "slack_history", "contact_search"] as const;
export const ACCOUNT_WRITE_OPERATIONS = ["mail_send", "files_write", "slack_post", "contact_update"] as const;
export type AccountReadOperation = (typeof ACCOUNT_READ_OPERATIONS)[number];
export type AccountWriteOperation = (typeof ACCOUNT_WRITE_OPERATIONS)[number];
export type AccountOperation = AccountReadOperation | AccountWriteOperation;

export const ACCOUNT_LIMITS = {
  mailSearchDefault: 20,
  mailSearchMax: 50,
  mailBodyChars: 65_536,
  filesListMax: 500,
  fileReadBytes: 262_144,
  fileWriteBytes: 1_048_576,
  slackHistoryDefault: 30,
  slackHistoryMax: 100,
  slackPostChars: 4_000,
  mailBodyWriteChars: 100_000,
  subjectChars: 300,
  recipients: 20,
  responseBytes: 8 * 1_048_576,
  callTimeoutMs: 30_000,
} as const;

/** Which kinds offer an operation (the Host also checks scopes and SMTP). */
export const ACCOUNT_OPERATION_KINDS: Readonly<Record<AccountOperation, readonly AccountConnectorKind[]>> = {
  mail_search: ["mail", "microsoft365", "google"],
  mail_read: ["mail", "microsoft365", "google"],
  files_list: ["webdav", "s3", "microsoft365", "google"],
  files_read: ["webdav", "s3", "microsoft365", "google"],
  slack_history: ["slack"],
  contact_search: ["carddav"],
  mail_send: ["mail", "microsoft365", "google"],
  files_write: ["webdav", "s3", "microsoft365", "google"],
  slack_post: ["slack"],
  contact_update: ["carddav"],
};

const noControl = (value: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const singleLine = (value: string) => !/[\r\n\u0000]/u.test(value);
export const accountPathSchema = z
  .string()
  .max(1_024)
  .refine((value) => singleLine(value) && noControl(value), "A path cannot contain line breaks or control characters.")
  .refine((value) => !value.split("/").some((segment) => segment === ".."), "A path cannot contain ..");
const mailboxSchema = z.string().trim().min(1).max(200).refine(singleLine);
const channelSchema = z.string().trim().toUpperCase().regex(/^C[A-Z0-9]{8,24}$/u, "Enter a channel ID (C…) of this account.");
const messageIdSchema = z.string().trim().min(1).max(512).refine(singleLine, "An id is one line.");

export const accountReadRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("mail_search"), mailbox: mailboxSchema.optional(), query: z.string().max(200).refine(singleLine).optional(), limit: z.number().int().min(1).max(ACCOUNT_LIMITS.mailSearchMax).optional() }).strict(),
  z.object({ operation: z.literal("mail_read"), mailbox: mailboxSchema.optional(), id: messageIdSchema }).strict(),
  z.object({ operation: z.literal("files_list"), path: accountPathSchema.optional() }).strict(),
  z.object({ operation: z.literal("files_read"), path: accountPathSchema }).strict(),
  z.object({ operation: z.literal("slack_history"), channel: channelSchema, limit: z.number().int().min(1).max(ACCOUNT_LIMITS.slackHistoryMax).optional() }).strict(),
  z.object({ operation: z.literal("contact_search"), query: z.string().max(200).refine(singleLine).optional(), limit: z.number().int().min(1).max(100).optional() }).strict(),
]);
export type AccountReadRequest = z.infer<typeof accountReadRequestSchema>;

export const accountWriteRequestSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("mail_send"),
      to: z.array(emailAddressSchema).min(1).max(ACCOUNT_LIMITS.recipients),
      cc: z.array(emailAddressSchema).max(ACCOUNT_LIMITS.recipients).optional(),
      subject: z.string().max(ACCOUNT_LIMITS.subjectChars).refine(singleLine, "A subject is one line."),
      body: z.string().max(ACCOUNT_LIMITS.mailBodyWriteChars).refine(noControl, "The body cannot contain control characters."),
      idempotencyKey: z.string().trim().min(1).max(200).refine(singleLine, "An idempotency key is one line.").optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("files_write"),
      path: accountPathSchema.refine((value) => value.replace(/\/+$/u, "").length > 0, "Name the file to write."),
      content: z.string().refine((value) => Buffer.byteLength(value, "utf8") <= ACCOUNT_LIMITS.fileWriteBytes, "The content is larger than 1 MiB."),
    })
    .strict(),
  z.object({ operation: z.literal("slack_post"), channel: channelSchema, text: z.string().min(1).max(ACCOUNT_LIMITS.slackPostChars) }).strict(),
  contactUpdateRequestSchema,
]);
export type AccountWriteRequest = z.infer<typeof accountWriteRequestSchema>;

/** Where an answer came from (specs/account-connectors.md, "Provenance"). */
export const accountProvenanceSchema = z
  .object({
    accountId: accountIdSchema,
    accountLabel: z.string().max(60),
    kind: accountConnectorKindSchema,
    identity: z.string().max(320).optional(),
    revision: z.string().min(1).max(160).optional(),
    service: z.string().max(300),
    resource: z.string().max(1_100),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type AccountProvenance = z.infer<typeof accountProvenanceSchema>;

const mailSummarySchema = z
  .object({
    id: z.string().max(512),
    from: z.string().max(1_000),
    to: z.string().max(4_000),
    subject: z.string().max(2_000),
    date: z.string().max(64),
    size: z.number().int().nonnegative(),
  })
  .strict();
export type AccountMailSummary = z.infer<typeof mailSummarySchema>;
export const accountMailMessageSchema = mailSummarySchema
  .extend({
    cc: z.string().max(4_000),
    body: z.string().max(ACCOUNT_LIMITS.mailBodyChars),
    bodyTruncated: z.boolean(),
    attachments: z.array(z.object({ name: z.string().max(300), size: z.number().int().nonnegative() }).strict()).max(100),
  })
  .strict();
export type AccountMailMessage = z.infer<typeof accountMailMessageSchema>;
const fileEntrySchema = z
  .object({ name: z.string().max(500), path: z.string().max(1_100), folder: z.boolean(), size: z.number().int().nonnegative(), modified: z.string().max(64) })
  .strict();
export type AccountFileEntry = z.infer<typeof fileEntrySchema>;
const slackMessageSchema = z.object({ ts: z.string().max(32), author: z.string().max(64), text: z.string().max(40_000) }).strict();
export type AccountSlackMessage = z.infer<typeof slackMessageSchema>;

export const accountReadResultSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("mail_search"), mailbox: z.string(), messages: z.array(mailSummarySchema).max(ACCOUNT_LIMITS.mailSearchMax) }).strict(),
  z.object({ operation: z.literal("mail_read"), mailbox: z.string(), message: accountMailMessageSchema }).strict(),
  z.object({ operation: z.literal("files_list"), path: z.string(), entries: z.array(fileEntrySchema).max(ACCOUNT_LIMITS.filesListMax), truncated: z.boolean() }).strict(),
  z.object({ operation: z.literal("files_read"), path: z.string(), size: z.number().int().nonnegative(), text: z.string() }).strict(),
  z.object({ operation: z.literal("slack_history"), channel: z.string(), channelLabel: z.string(), messages: z.array(slackMessageSchema).max(ACCOUNT_LIMITS.slackHistoryMax) }).strict(),
  contactSearchResultSchema,
]);
export type AccountReadResult = z.infer<typeof accountReadResultSchema>;

export const accountWriteResultSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("mail_send"), messageId: z.string().max(998), accepted: z.array(z.string().max(320)).max(40) }).strict(),
  z.object({ operation: z.literal("files_write"), path: z.string(), size: z.number().int().nonnegative() }).strict(),
  z.object({ operation: z.literal("slack_post"), channel: z.string(), ts: z.string().max(32) }).strict(),
  contactUpdateResultSchema,
]);
export type AccountWriteResult = z.infer<typeof accountWriteResultSchema>;

export const ACCOUNT_ERROR_CODES = ["auth", "scope", "malformed", "resource", "unavailable", "offline", "network", "notFound", "invalid", "conflict"] as const;
export const accountErrorCodeSchema = z.enum(ACCOUNT_ERROR_CODES);
export type AccountErrorCode = z.infer<typeof accountErrorCodeSchema>;
const failureSchema = z.object({ ok: z.literal(false), code: accountErrorCodeSchema, message: z.string().max(1_000), outcomeUncertain: z.boolean().optional() }).strict();
export type AccountFailure = z.infer<typeof failureSchema>;

export const accountReadResponseSchema = z.union([
  z.object({ ok: z.literal(true), provenance: accountProvenanceSchema, result: accountReadResultSchema }).strict(),
  failureSchema,
]);
export type AccountReadResponse = z.infer<typeof accountReadResponseSchema>;
export const accountWriteResponseSchema = z.union([
  z.object({ ok: z.literal(true), provenance: accountProvenanceSchema, result: accountWriteResultSchema }).strict(),
  failureSchema,
]);
export type AccountWriteResponse = z.infer<typeof accountWriteResponseSchema>;
