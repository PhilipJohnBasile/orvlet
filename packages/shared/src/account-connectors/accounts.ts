// Account connectors (specs/account-connectors.md): the stored, non-secret account records, the
// secret shapes the Host keeps in its OS-backed credential file, and the scopes of the user's own
// Microsoft and Google apps. Runtime-validated; nothing here contacts a service.
import { z } from "zod";
import { isPrivateNetworkHost } from "../remoteFiles.js";

export const ACCOUNT_CONNECTOR_KINDS = ["mail", "webdav", "s3", "slack", "microsoft365", "google", "carddav"] as const;
export const accountConnectorKindSchema = z.enum(ACCOUNT_CONNECTOR_KINDS);
export type AccountConnectorKind = z.infer<typeof accountConnectorKindSchema>;
/**
 * The kinds this version can add, check and use (row 962: mail over IMAP/SMTP, Slack, Google).
 * The other declared kinds are refused by the Host (`unavailable`) until their rows land.
 */
export const ACCOUNT_CONNECTOR_BUILT_KINDS = ["mail", "slack", "google", "carddav"] as const satisfies readonly AccountConnectorKind[];
export function isBuiltAccountConnectorKind(kind: string): kind is (typeof ACCOUNT_CONNECTOR_BUILT_KINDS)[number] {
  return (ACCOUNT_CONNECTOR_BUILT_KINDS as readonly string[]).includes(kind);
}

export const ACCOUNT_CONNECTOR_KIND_LABELS: Readonly<Record<AccountConnectorKind, string>> = {
  mail: "Mail (IMAP and SMTP)",
  webdav: "WebDAV files",
  s3: "S3-compatible bucket",
  slack: "Slack",
  microsoft365: "Microsoft 365",
  google: "Google (Gmail and Drive)",
  carddav: "Contacts (CardDAV)",
};

export const ACCOUNT_ID_PATTERN = /^acct-[0-9a-f]{12}$/u;
export const ACCOUNT_CONNECTOR_MAX_ACCOUNTS = 50;
export const ACCOUNT_CONNECTOR_MAX_PROJECTS = 50;
export const ACCOUNT_CONNECTOR_SECRET_PREFIX = "account-connector:";
/** The credential-file key of an account's secret. */
export function accountConnectorSecretKey(accountId: string): string {
  return `${ACCOUNT_CONNECTOR_SECRET_PREFIX}${accountId}`;
}

export const accountIdSchema = z.string().regex(ACCOUNT_ID_PATTERN, "An account id is acct- and 12 hexadecimal characters.");
const labelSchema = z.string().trim().min(1, "Give the account a name.").max(60, "Keep the name under 60 characters.");
const projectKeySchema = z.string().min(1).max(4_096);
const noControl = (value: string) => !/[\u0000-\u001f\u007f]/u.test(value);
const hostSchema = z
  .string()
  .trim()
  .min(1, "Enter the server name.")
  .max(253)
  .regex(/^(?:[A-Za-z0-9-]+\.)*[A-Za-z0-9-]+$|^\[[0-9A-Fa-f:.]+\]$|^\d{1,3}(?:\.\d{1,3}){3}$/u, "Enter a host name or an IP address.");
const portSchema = z.number().int().min(1).max(65_535);
export const MAIL_SECURITY = ["tls", "starttls", "none"] as const;
export const mailServerSchema = z
  .object({ host: hostSchema, port: portSchema, security: z.enum(MAIL_SECURITY) })
  .strict()
  .refine((server) => server.security !== "none" || isPrivateNetworkHost(server.host), {
    message: "A connection without TLS is allowed only to this Mac or a private network address.",
  });
export type MailServer = z.infer<typeof mailServerSchema>;
export const emailAddressSchema = z
  .string()
  .trim()
  .max(320)
  .regex(/^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$|^[^\s@<>()",;:]+@(?:localhost|\[[0-9.:]+\])$/u, "Enter an email address.");
export const mailboxNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(noControl, "A mailbox name cannot contain control characters.");

export const mailAccountSettingsSchema = z
  .object({
    address: emailAddressSchema,
    username: z.string().trim().min(1).max(320).refine(noControl),
    imap: mailServerSchema,
    smtp: mailServerSchema.nullable(),
    mailboxes: z.array(mailboxNameSchema).min(1).max(20),
  })
  .strict();

const httpUrl = (what: string) =>
  z
    .string()
    .trim()
    .max(2_048)
    .refine((value) => {
      try {
        const url = new URL(value);
        if (url.username || url.password || url.hash) return false;
        return url.protocol === "https:" || (url.protocol === "http:" && isPrivateNetworkHost(url.hostname));
      } catch {
        return false;
      }
    }, `${what} must be an https:// address (http:// only on this Mac or a private network), without a user name.`);

export const webdavAccountSettingsSchema = z
  .object({ url: httpUrl("The WebDAV address"), username: z.string().trim().max(320).refine(noControl) })
  .strict();

export const s3AccountSettingsSchema = z
  .object({
    endpoint: httpUrl("The S3 endpoint"),
    region: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9-]+$/u),
    bucket: z.string().trim().min(3).max(63).regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/u, "Enter the bucket name."),
    prefix: z.string().trim().max(512).refine((value) => noControl(value) && !value.split("/").includes(".."), "The prefix cannot contain .. or control characters."),
    accessKeyId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9+/=_-]+$/u),
  })
  .strict();

export const SLACK_ACCOUNT_CHANNEL_PATTERN = /^C[A-Z0-9]{8,24}$/u;
export const slackAccountSettingsSchema = z
  .object({
    channels: z
      .array(
        z
          .object({
            id: z.string().trim().toUpperCase().regex(SLACK_ACCOUNT_CHANNEL_PATTERN, "Enter a public or private channel ID (C…)."),
            label: z.string().trim().min(1).max(80).refine(noControl),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();

export const MICROSOFT_SCOPES = ["offline_access", "User.Read", "Mail.Read", "Mail.Send", "Files.Read", "Files.ReadWrite"] as const;
export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/drive.file",
] as const;
export type MicrosoftScope = (typeof MICROSOFT_SCOPES)[number];
export type GoogleScope = (typeof GOOGLE_SCOPES)[number];
/** What each scope allows, in the words Settings shows before consent. */
export const OAUTH_SCOPE_DESCRIPTIONS: Readonly<Record<MicrosoftScope | GoogleScope, string>> = {
  offline_access: "Keep the sign-in so Orvlet can act when you ask, without signing in each time",
  "User.Read": "Read your profile (name and email) to show which account is signed in",
  "Mail.Read": "Read your mail",
  "Mail.Send": "Send mail as you (each message asks you first)",
  "Files.Read": "Read your OneDrive files",
  "Files.ReadWrite": "Read and write your OneDrive files (each write asks you first)",
  openid: "Confirm which Google account is signed in",
  email: "Read your email address to show which account is signed in",
  "https://www.googleapis.com/auth/gmail.readonly": "Read your Gmail",
  "https://www.googleapis.com/auth/gmail.send": "Send Gmail as you (each message asks you first)",
  "https://www.googleapis.com/auth/drive.readonly": "Read your Google Drive files",
  "https://www.googleapis.com/auth/drive.file": "Create Drive files (each write asks you first)",
};

/** Non-secret grant-to-identity binding stored in accounts.json (specs/account-connectors.md). */
export const oauthGrantBindingSchema = z
  .object({
    id: z.string().regex(/^grant_[0-9a-f]{32}$/u),
    identity: emailAddressSchema,
    refreshTokenDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();
export type OAuthGrantBinding = z.infer<typeof oauthGrantBindingSchema>;

export const microsoft365AccountSettingsSchema = z
  .object({
    clientId: z.string().trim().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u, "Enter the application (client) ID of your app registration."),
    tenant: z
      .string()
      .trim()
      .regex(/^(?:common|organizations|consumers|[0-9a-fA-F-]{36}|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/u, "Enter common, organizations, consumers, a tenant ID or a domain."),
    scopes: z.array(z.enum(MICROSOFT_SCOPES)).min(1).max(MICROSOFT_SCOPES.length),
    loginHint: emailAddressSchema.optional(),
  })
  .strict();

export const googleAccountSettingsSchema = z
  .object({
    clientId: z.string().trim().max(256).regex(/^[0-9A-Za-z._-]+\.apps\.googleusercontent\.com$/u, "Enter the client ID of your Google OAuth client (….apps.googleusercontent.com)."),
    scopes: z.array(z.enum(GOOGLE_SCOPES)).min(1).max(GOOGLE_SCOPES.length),
    loginHint: emailAddressSchema.optional(),
  })
  .strict();

/** The same host and port as `url`; a CardDAV password must never be sent to a second host. */
function sameOrigin(url: string, other: string): boolean {
  try {
    return new URL(url).origin === new URL(other).origin;
  } catch {
    return false;
  }
}

export const carddavAccountSettingsSchema = z
  .object({
    /** The server root or the address book collection itself. */
    url: httpUrl("The CardDAV address"),
    username: z.string().trim().min(1).max(320).refine(noControl),
    /** The exact address book collection when the root serves several; same origin as `url`. */
    addressBookUrl: httpUrl("The address book address").optional(),
  })
  .strict()
  .refine((settings) => !settings.addressBookUrl || sameOrigin(settings.url, settings.addressBookUrl), {
    message: "The address book address must be on the same server as the CardDAV address.",
    path: ["addressBookUrl"],
  });

export const accountSecretBindingSchema = z.string().regex(/^sb1_[0-9a-f]{64}$/u);

const base = {
  id: accountIdSchema,
  label: labelSchema,
  projects: z.array(projectKeySchema).max(ACCOUNT_CONNECTOR_MAX_PROJECTS),
  createdAt: z.number().int().nonnegative(),
  /** What the service itself reported at the last check or sign-in; never typed by the user. */
  identity: z.string().max(320).optional(),
  /** Domain-separated SHA-256 digest binding static saved secret material to this account record. */
  secretBinding: accountSecretBindingSchema.optional(),
};

export const accountConnectorAccountSchema = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("mail"), settings: mailAccountSettingsSchema }).strict(),
  z.object({ ...base, kind: z.literal("webdav"), settings: webdavAccountSettingsSchema }).strict(),
  z.object({ ...base, kind: z.literal("s3"), settings: s3AccountSettingsSchema }).strict(),
  z.object({ ...base, kind: z.literal("slack"), settings: slackAccountSettingsSchema }).strict(),
  z.object({ ...base, kind: z.literal("microsoft365"), settings: microsoft365AccountSettingsSchema, oauthGrant: oauthGrantBindingSchema.optional() }).strict(),
  z.object({ ...base, kind: z.literal("google"), settings: googleAccountSettingsSchema, oauthGrant: oauthGrantBindingSchema.optional() }).strict(),
  z.object({ ...base, kind: z.literal("carddav"), settings: carddavAccountSettingsSchema }).strict(),
]);
export type AccountConnectorAccount = z.infer<typeof accountConnectorAccountSchema>;
export type AccountOfKind<K extends AccountConnectorKind> = Extract<AccountConnectorAccount, { kind: K }>;

export const accountConnectorsFileSchema = z
  .object({ version: z.literal(1), accounts: z.array(accountConnectorAccountSchema).max(ACCOUNT_CONNECTOR_MAX_ACCOUNTS) })
  .strict();
export type AccountConnectorsFile = z.infer<typeof accountConnectorsFileSchema>;

const secretText = z.string().min(1).max(4_096);
/** The secret of each kind, kept only in the Host's OS-backed credential file. */
export const accountConnectorSecretSchemas = {
  mail: z.object({ password: secretText }).strict(),
  webdav: z.object({ password: z.string().max(4_096) }).strict(),
  s3: z.object({ secretAccessKey: secretText }).strict(),
  slack: z.object({ token: z.string().regex(/^xox[bp]-[A-Za-z0-9-]{10,}$/u, "A Slack token starts with xoxb- or xoxp-.") }).strict(),
  microsoft365: z.object({ refreshToken: secretText.optional() }).strict(),
  google: z.object({ clientSecret: secretText, refreshToken: secretText.optional() }).strict(),
  carddav: z.object({ password: secretText }).strict(),
} as const;
export type AccountConnectorSecret<K extends AccountConnectorKind = AccountConnectorKind> = z.infer<(typeof accountConnectorSecretSchemas)[K]>;

/** Every secret value of a stored secret object, for redaction. */
export function accountSecretValues(secret: Record<string, unknown> | null | undefined): string[] {
  return Object.values(secret ?? {}).filter((value): value is string => typeof value === "string" && value.length >= 4);
}
