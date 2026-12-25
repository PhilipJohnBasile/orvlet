// CalDAV calendar accounts (specs/caldav-calendar-accounts.md, row 3239): runtime-validated account,
// cache, event, conflict and command shapes. Nothing here contacts a server. The raw iCalendar body
// stays in the Host cache; renderer views carry only the fields Settings shows.
import { z } from "zod";
import { isPrivateNetworkHost } from "./remoteFiles.js";

export const CALDAV_ACCOUNT_ID_PATTERN = /^cal-[0-9a-f]{12}$/u;
export const calDavAccountIdSchema = z
  .string()
  .regex(CALDAV_ACCOUNT_ID_PATTERN, "A CalDAV account id is cal- and 12 hexadecimal characters.");
export const CALDAV_SECRET_PREFIX = "caldav:";
export function calDavSecretKey(accountId: string): string {
  return `${CALDAV_SECRET_PREFIX}${accountId}`;
}
export const CALDAV_RESPONSE_BYTES = 8 * 1_048_576;
export const CALDAV_TIMEOUT_MS = 20_000;

const noControl = (value: string) => !/[\u0000-\u001f\u007f]/u.test(value);
const labelSchema = z
  .string()
  .trim()
  .min(1, "Give the account a name.")
  .max(60, "Keep the name under 60 characters.");
const usernameSchema = z
  .string()
  .trim()
  .max(320)
  .refine(noControl, "A user name cannot contain control characters.");
const hrefSchema = z
  .string()
  .trim()
  .min(1)
  .max(2_048)
  .refine(noControl, "A calendar address cannot contain control characters.");
const etagSchema = z
  .string()
  .min(1)
  .max(1_024)
  .refine(noControl, "An ETag cannot contain control characters.");
const icalendarSchema = z.string().min(1).max(262_144);
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);

/** The account URL must be https, or http only on this Mac or a private network address. */
export const calDavAccountUrlSchema = z
  .string()
  .trim()
  .max(2_048)
  .refine((value) => {
    try {
      const url = new URL(value);
      if (url.username || url.password || url.hash) return false;
      return (
        url.protocol === "https:" ||
        (url.protocol === "http:" && isPrivateNetworkHost(url.hostname))
      );
    } catch {
      return false;
    }
  }, "Use an https:// CalDAV address (http:// only on this Mac or a private network), without a user name.");

export const calDavAccountSchema = z
  .object({
    id: calDavAccountIdSchema,
    label: labelSchema,
    url: calDavAccountUrlSchema,
    username: usernameSchema,
    createdAt: timestamp,
    /** What the server itself reported at the last successful sync; never typed by the user. */
    identity: z.string().max(320).optional(),
  })
  .strict();
export type CalDavAccount = z.infer<typeof calDavAccountSchema>;
export const calDavAccountsFileSchema = z
  .object({ version: z.literal(1), accounts: z.array(calDavAccountSchema).max(50) })
  .strict();
export type CalDavAccountsFile = z.infer<typeof calDavAccountsFileSchema>;
export const calDavSecretSchema = z.object({ password: z.string().min(1).max(4_096) }).strict();
export type CalDavSecret = z.infer<typeof calDavSecretSchema>;

export const calDavCalendarSchema = z
  .object({
    href: hrefSchema,
    name: z.string().max(500),
    ctag: z.string().max(1_024).optional(),
    syncToken: z.string().max(2_048).optional(),
    componentTypes: z.array(z.string().max(64)).max(32),
  })
  .strict();
export type CalDavCalendar = z.infer<typeof calDavCalendarSchema>;

export const CALDAV_EVENT_STATUSES = ["confirmed", "tentative", "cancelled"] as const;
export const calDavEventViewSchema = z
  .object({
    uid: z.string().max(1_024),
    href: hrefSchema,
    calendarHref: hrefSchema,
    etag: etagSchema,
    summary: z.string().max(500),
    description: z.string().max(10_000),
    location: z.string().max(2_000),
    start: timestamp,
    end: timestamp,
    allDay: z.boolean(),
    status: z.enum(CALDAV_EVENT_STATUSES),
    sequence: z.number().int().min(0).max(2_147_483_647),
    lastSeenAt: timestamp,
  })
  .strict()
  .refine((event) => event.end >= event.start, "The event ends before it starts.");
export type CalDavEventView = z.infer<typeof calDavEventViewSchema>;
export const calDavCachedEventSchema = calDavEventViewSchema
  .extend({ raw: icalendarSchema })
  .strict();
export type CalDavCachedEvent = z.infer<typeof calDavCachedEventSchema>;

export const CALDAV_CONFLICT_KINDS = ["create", "update", "delete"] as const;
export const calDavConflictSideSchema = z
  .object({ etag: etagSchema.nullable(), raw: icalendarSchema })
  .strict();
export const calDavConflictSchema = z
  .object({
    id: z.string().regex(/^conf-[0-9a-f]{16}$/u),
    kind: z.enum(CALDAV_CONFLICT_KINDS),
    href: hrefSchema,
    calendarHref: hrefSchema,
    detectedAt: timestamp,
    local: calDavConflictSideSchema.nullable(),
    remote: calDavConflictSideSchema.nullable(),
  })
  .strict();
export type CalDavConflict = z.infer<typeof calDavConflictSchema>;

export const calDavSyncErrorSchema = z
  .object({
    calendarHref: hrefSchema.optional(),
    code: z.string().max(64),
    message: z.string().max(1_000),
  })
  .strict();
export type CalDavSyncError = z.infer<typeof calDavSyncErrorSchema>;

export const calDavCacheSchema = z
  .object({
    version: z.literal(1),
    accountId: calDavAccountIdSchema,
    calendars: z.array(calDavCalendarSchema).max(512),
    events: z.array(calDavCachedEventSchema).max(10_000),
    conflicts: z.array(calDavConflictSchema).max(1_000),
    syncedAt: timestamp.optional(),
    errors: z.array(calDavSyncErrorSchema).max(64),
  })
  .strict();
export type CalDavCache = z.infer<typeof calDavCacheSchema>;

export const calDavConflictSideViewSchema = z
  .object({
    etag: z.string().max(1_024).nullable(),
    uid: z.string().max(1_024),
    summary: z.string().max(500),
    description: z.string().max(10_000),
    location: z.string().max(2_000),
    start: timestamp,
    end: timestamp,
    allDay: z.boolean(),
    status: z.enum(CALDAV_EVENT_STATUSES),
    sequence: z.number().int().min(0).max(2_147_483_647),
  })
  .strict();
export const calDavConflictViewSchema = z
  .object({
    id: z.string().max(64),
    kind: z.enum(CALDAV_CONFLICT_KINDS),
    href: hrefSchema,
    calendarHref: hrefSchema,
    detectedAt: timestamp,
    local: calDavConflictSideViewSchema.nullable(),
    remote: calDavConflictSideViewSchema.nullable(),
  })
  .strict();
export type CalDavConflictView = z.infer<typeof calDavConflictViewSchema>;

export const calDavAccountViewSchema = z
  .object({
    account: calDavAccountSchema,
    calendars: z.array(calDavCalendarSchema).max(512),
    events: z.array(calDavEventViewSchema).max(1_000),
    eventsTruncated: z.boolean(),
    conflicts: z.array(calDavConflictViewSchema).max(1_000),
    syncedAt: timestamp.optional(),
    lastErrors: z.array(calDavSyncErrorSchema).max(64),
    lastError: z.string().max(1_000).optional(),
  })
  .strict();
export type CalDavAccountView = z.infer<typeof calDavAccountViewSchema>;
export const calDavStateSchema = z
  .object({
    accounts: z.array(calDavAccountViewSchema).max(50),
    problem: z.string().max(1_000).optional(),
  })
  .strict();
export type CalDavState = z.infer<typeof calDavStateSchema>;

const calDavEventFieldsSchema = z
  .object({
    summary: z.string().trim().max(500),
    description: z.string().max(10_000),
    location: z.string().max(2_000),
    start: timestamp,
    end: timestamp,
    allDay: z.boolean(),
  })
  .strict();
export const calDavEventDraftSchema = calDavEventFieldsSchema.refine(
  (draft) => draft.end >= draft.start,
  "The event ends before it starts.",
);
export type CalDavEventDraft = z.infer<typeof calDavEventDraftSchema>;
export const calDavEventChangesSchema = calDavEventFieldsSchema.partial();
export type CalDavEventChanges = z.infer<typeof calDavEventChangesSchema>;

export const CALDAV_FAILURE_CODES = [
  "auth",
  "network",
  "redirect",
  "invalid",
  "notFound",
  "conflict",
  "malformed",
  "offline",
  "unavailable",
] as const;
export type CalDavFailureCode = (typeof CALDAV_FAILURE_CODES)[number];

export const calDavCommandSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("saveAccount"),
      accountId: calDavAccountIdSchema.optional(),
      draft: z
        .object({ label: labelSchema, url: calDavAccountUrlSchema, username: usernameSchema })
        .strict(),
      /** Sent once when the user saves; absent keeps the stored password. */
      secret: z.string().max(4_096).optional(),
    })
    .strict(),
  z.object({ type: z.literal("removeAccount"), accountId: calDavAccountIdSchema }).strict(),
  z.object({ type: z.literal("sync"), accountId: calDavAccountIdSchema }).strict(),
  z
    .object({
      type: z.literal("createEvent"),
      accountId: calDavAccountIdSchema,
      calendarHref: hrefSchema,
      event: calDavEventDraftSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("updateEvent"),
      accountId: calDavAccountIdSchema,
      href: hrefSchema,
      changes: calDavEventChangesSchema,
    })
    .strict(),
  z
    .object({ type: z.literal("deleteEvent"), accountId: calDavAccountIdSchema, href: hrefSchema })
    .strict(),
  z
    .object({
      type: z.literal("resolveConflict"),
      accountId: calDavAccountIdSchema,
      conflictId: z.string().max(64),
      resolution: z.enum(["keepLocal", "keepRemote"]),
    })
    .strict(),
]);
export type CalDavCommand = z.infer<typeof calDavCommandSchema>;

export type CalDavCommandResult =
  | { ok: true; state: CalDavState; message?: string; conflict?: CalDavConflictView }
  | {
      ok: false;
      state: CalDavState;
      code: CalDavFailureCode;
      message: string;
      conflict?: CalDavConflictView;
    };
