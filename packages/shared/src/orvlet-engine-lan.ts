/**
 * Opt-in LAN model sharing for the Orvlet Engine (specs/orvlet-engine-lan-sharing.md): the shapes
 * Main, the Host and Settings exchange. The LAN key appears only in `lanKey` answers to an explicit
 * Copy key; no other shape here can carry it.
 */
import { z } from "zod";

/** The preferred port offered first; the engine tries the next nine when it is taken. */
export const ORVLET_ENGINE_LAN_DEFAULT_PORT = 47_832;

/** `orvlet-lan-` and 256 random bits as lowercase hexadecimal. */
export const orvletEngineLanKeySchema = z.string().regex(/^orvlet-lan-[0-9a-f]{64}$/u);

/** Further named LAN keys (row 2369): as many as the engine accepts besides the primary key. */
export const ORVLET_ENGINE_LAN_NAMED_KEY_MAX = 8;
/** What a named LAN key may do (row 2369): the same scopes the engine enforces. */
export const ORVLET_ENGINE_LAN_NAMED_KEY_SCOPES = ["inference", "models:read"] as const;
export const orvletEngineLanNamedKeyScopeSchema = z.enum(ORVLET_ENGINE_LAN_NAMED_KEY_SCOPES);
export type OrvletEngineLanNamedKeyScope = z.infer<typeof orvletEngineLanNamedKeyScopeSchema>;

/** A LAN key's name: 1 to 40 characters on one line (the engine's own limit). */
export const orvletEngineLanNamedKeyNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[^\r\n]+$/u);

/** One further named key as Settings lists it: never its text or its hash. */
export const orvletEngineLanNamedKeySchema = z
  .object({
    name: orvletEngineLanNamedKeyNameSchema,
    /** `orvlet-lan-` and the key's first 8 hex digits, to tell keys apart. */
    prefix: z.string().regex(/^orvlet-lan-[0-9a-f]{8}$/u),
    scopes: z.array(orvletEngineLanNamedKeyScopeSchema).min(1).max(2),
  })
  .strict();
export type OrvletEngineLanNamedKey = z.infer<typeof orvletEngineLanNamedKeySchema>;

/** A key's scopes: one or both, each at most once (the engine refuses duplicates the same way). */
const namedKeyScopesSchema = z
  .array(orvletEngineLanNamedKeyScopeSchema)
  .min(1)
  .max(2)
  .refine((values) => new Set(values).size === values.length, "Each scope at most once");

/** What Settings asks for when adding a named key; its text is in the answer, once. */
export const orvletEngineLanNamedKeyCreateSchema = z
  .object({ name: orvletEngineLanNamedKeyNameSchema, scopes: namedKeyScopesSchema })
  .strict();
export type OrvletEngineLanNamedKeyCreate = z.infer<typeof orvletEngineLanNamedKeyCreateSchema>;

const port = z.number().int().min(1024).max(65_535);
const seconds = z.number().nonnegative();
const count = z.number().int().nonnegative();

export const orvletEngineLanClientSchema = z
  .object({
    address: z.string().min(1).max(64),
    firstSeen: seconds,
    lastSeen: seconds,
    requests: count,
    refused: count,
    active: count,
    limitedUntil: seconds.nullish(),
  })
  .strict();
export type OrvletEngineLanClient = z.infer<typeof orvletEngineLanClientSchema>;

/** The engine's answer to `lanSharingStart`, `lanSharingStop` and `lanSharingStatus`. */
export const orvletEngineLanStatusSchema = z
  .object({
    enabled: z.boolean(),
    address: z.string().min(1).max(64).nullish(),
    port: port.nullish(),
    preferredPort: port.nullish(),
    /** `https` when the share uses its certificate (specs/orvlet-engine-lan-sharing.md, "HTTPS"). */
    scheme: z.enum(["http", "https"]).nullish(),
    advertised: z.array(z.enum(["_orvlet._tcp", "_openai._tcp"])).max(2),
    /** Registered types whose latest DNS-SD result is an error (specs/orvlet-engine-lan-sharing.md, "Registration results"). */
    advertiseErrors: z
      .array(z.object({ type: z.enum(["_orvlet._tcp", "_openai._tcp"]), code: z.number().int() }).strict())
      .max(2)
      .optional(),
    startedAt: seconds.nullish(),
    clients: z.array(orvletEngineLanClientSchema).max(256),
  })
  .strict();
export type OrvletEngineLanStatus = z.infer<typeof orvletEngineLanStatusSchema>;

/** What Settings asks for when the user turns sharing on. */
export const orvletEngineLanStartRequestSchema = z
  .object({
    address: z.string().min(7).max(15),
    port,
    advertise: z.boolean(),
    advertiseOpenAI: z.boolean(),
    https: z.boolean().optional(),
    /** A passkey session token, required only while passkey gating is on (row 1515). */
    passkeySessionToken: z.string().min(1).max(512).optional(),
  })
  .strict();
export type OrvletEngineLanStartRequest = z.infer<typeof orvletEngineLanStartRequestSchema>;

/** Passkey summaries for Settings (row 1515): public facts only, never a token or key. */
export const orvletEngineLanPasskeySchema = z
  .object({
    enabled: z.boolean(),
    credentials: z
      .array(
        z
          .object({
            id: z.string().min(1).max(1024),
            label: z.string().max(128),
            createdAt: z.number().int().nonnegative(),
            revokedAt: z.number().int().nonnegative().nullable(),
            signCount: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(64),
    sessions: z
      .array(
        z
          .object({
            id: z.string().min(1).max(128),
            credentialId: z.string().max(1024).nullable(),
            createdAt: z.number().int().nonnegative(),
            expiresAt: z.number().int().nonnegative(),
            revokedAt: z.number().int().nonnegative().nullable(),
            viaRecoveryCode: z.boolean(),
          })
          .strict(),
      )
      .max(256),
  })
  .strict();
export type OrvletEngineLanPasskey = z.infer<typeof orvletEngineLanPasskeySchema>;

const b64urlText = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/u);

/** Passkey operation shapes Settings ↔ Main exchange (row 1515, wave 4). Secrets only where minted. */
export const orvletEngineLanPasskeyStatusSchema = orvletEngineLanPasskeySchema
  .extend({
    history: z
      .array(
        z
          .object({
            at: z.number().int().nonnegative(),
            kind: z.enum(["credential-enrolled", "credential-revoked", "sign-in", "session-revoked", "recovery-code-generated", "recovery-code-used", "gating-changed"]),
            detail: z.string().max(256),
          })
          .strict(),
      )
      .max(512),
  })
  .strict();
export type OrvletEngineLanPasskeyStatus = z.infer<typeof orvletEngineLanPasskeyStatusSchema>;

export const orvletEngineLanPasskeyRegistrationOptionsSchema = z
  .object({
    challenge: b64urlText(128),
    rp: z.object({ id: z.string().min(1).max(253), name: z.string().min(1).max(128) }).strict(),
    user: z
      .object({ id: b64urlText(128), name: z.string().min(1).max(256), displayName: z.string().min(1).max(256) })
      .strict(),
    pubKeyCredParams: z.array(z.object({ type: z.literal("public-key"), alg: z.number().int() }).strict()).max(8),
    timeout: z.number().int().positive().max(600_000),
    attestation: z.literal("none"),
    excludeCredentials: z.array(z.object({ type: z.literal("public-key"), id: b64urlText(1024) }).strict()).max(64),
  })
  .strict();
export type OrvletEngineLanPasskeyRegistrationOptions = z.infer<typeof orvletEngineLanPasskeyRegistrationOptionsSchema>;

export const orvletEngineLanPasskeyAuthenticationOptionsSchema = z
  .object({
    challenge: b64urlText(128),
    rpId: z.string().min(1).max(253),
    timeout: z.number().int().positive().max(600_000),
    allowCredentials: z.array(z.object({ type: z.literal("public-key"), id: b64urlText(1024) }).strict()).max(64),
  })
  .strict();
export type OrvletEngineLanPasskeyAuthenticationOptions = z.infer<typeof orvletEngineLanPasskeyAuthenticationOptionsSchema>;

export const orvletEngineLanPasskeyFinishRegistrationSchema = z
  .object({ credentialId: b64urlText(1024), clientDataJSON: b64urlText(8192), attestationObject: b64urlText(65_536) })
  .strict();
export type OrvletEngineLanPasskeyFinishRegistration = z.infer<typeof orvletEngineLanPasskeyFinishRegistrationSchema>;

export const orvletEngineLanPasskeyFinishAuthenticationSchema = z
  .object({
    credentialId: b64urlText(1024),
    clientDataJSON: b64urlText(8192),
    authenticatorData: b64urlText(8192),
    signature: b64urlText(2048),
  })
  .strict();
export type OrvletEngineLanPasskeyFinishAuthentication = z.infer<typeof orvletEngineLanPasskeyFinishAuthenticationSchema>;

/** A minted passkey session: the token appears only in this direct answer. */
export const orvletEngineLanPasskeySessionResultSchema = z
  .object({
    sessionToken: z.string().min(1).max(512),
    session: orvletEngineLanPasskeySchema.shape.sessions.element,
  })
  .strict();
export type OrvletEngineLanPasskeySessionResult = z.infer<typeof orvletEngineLanPasskeySessionResultSchema>;

export const orvletEngineLanPasskeyCredentialSchema = orvletEngineLanPasskeySchema.shape.credentials.element;
export type OrvletEngineLanPasskeyCredential = z.infer<typeof orvletEngineLanPasskeyCredentialSchema>;

/** The plain part of `{home}/.orvlet/v2/engine-lan-sharing.json`. */
export const orvletEngineLanSettingsSchema = z
  .object({
    address: z.string().min(7).max(15).nullable(),
    port,
    advertise: z.boolean(),
    advertiseOpenAI: z.boolean(),
    /** Use HTTPS with the share's self-signed certificate (absent in older files: off). */
    https: z.boolean().optional(),
  })
  .strict();
export type OrvletEngineLanSettings = z.infer<typeof orvletEngineLanSettingsSchema>;

export const orvletEngineLanInterfaceSchema = z
  .object({
    address: z.string().min(7).max(15),
    interfaceName: z.string().max(64),
    kind: z.enum(["lan", "tailscale"]),
  })
  .strict();
export type OrvletEngineLanInterface = z.infer<typeof orvletEngineLanInterfaceSchema>;

/** The share's self-signed certificate: public facts Settings shows. */
export const orvletEngineLanCertificateInfoSchema = z
  .object({
    fingerprint: z.string().regex(/^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/u),
    addresses: z.array(z.string().min(1).max(253)).max(80),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletEngineLanCertificateInfo = z.infer<typeof orvletEngineLanCertificateInfoSchema>;

/** The certificate itself (PEM, public), only in the answer to Export certificate. */
export const orvletEngineLanCertificatePemSchema = z
  .string()
  .max(16_384)
  .regex(/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?$/u);

/** Settings → Model library → Engine → Share on the local network. */
export const orvletEngineLanViewSchema = z
  .object({
    settings: orvletEngineLanSettingsSchema,
    hasKey: z.boolean(),
    /** Further named keys (row 2369), each revocable on its own; never their text. */
    namedKeys: z.array(orvletEngineLanNamedKeySchema).max(ORVLET_ENGINE_LAN_NAMED_KEY_MAX),
    interfaces: z.array(orvletEngineLanInterfaceSchema).max(64),
    status: orvletEngineLanStatusSchema,
    /** The share's certificate, once one was made (public facts only). */
    certificate: orvletEngineLanCertificateInfoSchema.nullable().optional(),
    /** Passkey gating summaries, when the passkey store is configured (row 1515). */
    passkey: orvletEngineLanPasskeySchema.optional(),
  })
  .strict();
export type OrvletEngineLanView = z.infer<typeof orvletEngineLanViewSchema>;

export const DEFAULT_ORVLET_ENGINE_LAN_SETTINGS: OrvletEngineLanSettings = {
  address: null,
  port: ORVLET_ENGINE_LAN_DEFAULT_PORT,
  advertise: true,
  advertiseOpenAI: false,
};

export const ORVLET_ENGINE_LAN_OFF: OrvletEngineLanStatus = { enabled: false, advertised: [], clients: [] };

/** The address devices use, or null while sharing is off. */
export function orvletEngineLanBaseUrl(status: OrvletEngineLanStatus): string | null {
  return status.enabled && status.address && status.port
    ? `${status.scheme === "https" ? "https" : "http"}://${status.address}:${status.port}/v1`
    : null;
}
