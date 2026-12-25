// Client capability negotiation (specs/client-protocol-extensions.md, row 1932). `initialize`
// carries `_meta.orvlet`; the answer tells the client the server version and exactly which methods
// and notifications this connection can use. Nothing is ignored silently: an option, notification
// or method the server does not know is refused with the names that were not understood.
import { z } from "zod";
import { ACP_PROTOCOL_VERSION, AcpError, AcpErrorCode } from "../protocol.js";
import { ACP_SCHEMA_VERSION_V135 } from "../v135.js";

/** Version of the `_orvlet/...` extension surface (bumped when a method's meaning changes). */
export const ORVLET_EXTENSION_VERSION = 1;

/** Extension requests that are callable without an opt-in. */
export const STABLE_EXTENSION_METHODS = [
  "_orvlet/session/external_content",
  "_orvlet/session/append_context",
  "_orvlet/session/list_turns",
  "_orvlet/session/fork",
  "_orvlet/session/export",
  "_orvlet/session/import",
  "_orvlet/session/handoff_checkpoints",
  "_orvlet/session/resume_handoff_checkpoint",
  "_orvlet/session/page_turns",
  "_orvlet/session/resources/add",
  "_orvlet/session/resources/remove",
  "_orvlet/session/resources/list",
  "_orvlet/session/resources/find",
  "_orvlet/fs/read_file",
  "_orvlet/fs/write_file",
  "_orvlet/fs/create_directory",
  "_orvlet/fs/read_directory",
  "_orvlet/fs/get_metadata",
  "_orvlet/fs/copy",
  "_orvlet/fs/remove",
  "_orvlet/config/read",
  "_orvlet/config/write",
] as const;

/** Extension requests a connection must opt in to with `experimentalApi: true`. */
export const EXPERIMENTAL_EXTENSION_METHODS = [
  "_orvlet/fs/watch",
  "_orvlet/fs/unwatch",
  "_orvlet/command/exec",
  "_orvlet/command/write",
  "_orvlet/command/resize",
  "_orvlet/command/terminate",
  "_orvlet/plugins/reload",
  "_orvlet/plugins/reload_confirm",
] as const;

/** Notifications a client may opt out of. `session/update` is not one of them. */
export const OPTIONAL_EXTENSION_NOTIFICATIONS = [
  "_orvlet/fs/changed",
  "_orvlet/command/output",
  "_orvlet/session/resources_changed",
  "_orvlet/config/changed",
] as const;

const requestedOptionsSchema = z
  .object({
    experimentalApi: z.boolean().optional(),
    optOutNotifications: z.array(z.string().min(1).max(128)).max(64).optional(),
    requireMethods: z.array(z.string().min(1).max(128)).max(128).optional(),
  })
  .strict();

const KNOWN_OPTIONS = new Set(["experimentalApi", "optOutNotifications", "requireMethods"]);

/** What one connection negotiated at `initialize`. */
export interface NegotiatedCapabilities {
  experimentalApi: boolean;
  optedOutNotifications: ReadonlySet<string>;
}

export const DEFAULT_CAPABILITIES: NegotiatedCapabilities = Object.freeze({
  experimentalApi: false,
  optedOutNotifications: new Set<string>(),
});

export interface CapabilityNegotiation {
  capabilities: NegotiatedCapabilities;
  /** The `_meta.orvlet` object of the `initialize` result. */
  result: Record<string, unknown>;
}

/**
 * Reads `initialize` `_meta` and answers with the server's side. `methods` are all request methods
 * this server implements (stable and experimental).
 */
export function negotiateCapabilities(input: {
  meta: Record<string, unknown> | null | undefined;
  serverVersion: string;
}): CapabilityNegotiation {
  const raw = input.meta?.orvlet;
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw)))
    throw new AcpError(AcpErrorCode.InvalidParams, "_meta.orvlet must be an object.");
  const unknownOptions = Object.keys(raw ?? {}).filter((key) => !KNOWN_OPTIONS.has(key));
  if (unknownOptions.length > 0)
    throw new AcpError(
      AcpErrorCode.InvalidParams,
      `Unsupported initialize option: ${unknownOptions.join(", ")}.`,
      { unsupportedOptions: unknownOptions },
    );
  const options = requestedOptionsSchema.safeParse(pickKnown(raw as Record<string, unknown> | undefined));
  if (!options.success)
    throw new AcpError(AcpErrorCode.InvalidParams, "Invalid initialize options.", {
      issues: options.error.issues.slice(0, 10).map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    });

  const optOut = [...new Set(options.data.optOutNotifications ?? [])];
  const unsupportedNotifications = optOut.filter(
    (name) => !(OPTIONAL_EXTENSION_NOTIFICATIONS as readonly string[]).includes(name),
  );
  if (unsupportedNotifications.length > 0)
    throw new AcpError(
      AcpErrorCode.InvalidParams,
      `Unsupported notification opt-out: ${unsupportedNotifications.join(", ")}.`,
      { unsupportedNotifications },
    );

  const experimentalApi = options.data.experimentalApi === true;
  const allMethods: readonly string[] = [...STABLE_EXTENSION_METHODS, ...EXPERIMENTAL_EXTENSION_METHODS];
  const unsupportedMethods = (options.data.requireMethods ?? []).filter((name) => !allMethods.includes(name));
  if (unsupportedMethods.length > 0)
    throw new AcpError(
      AcpErrorCode.InvalidParams,
      `This server does not support: ${unsupportedMethods.join(", ")}.`,
      { unsupportedMethods },
    );

  return {
    capabilities: { experimentalApi, optedOutNotifications: new Set(optOut) },
    result: {
      serverVersion: input.serverVersion,
      extensionVersion: ORVLET_EXTENSION_VERSION,
      acpSchemaVersion: ACP_SCHEMA_VERSION_V135,
      experimentalApi,
      methods: experimentalApi ? [...STABLE_EXTENSION_METHODS, ...EXPERIMENTAL_EXTENSION_METHODS] : [...STABLE_EXTENSION_METHODS],
      experimentalMethods: experimentalApi ? [] : [...EXPERIMENTAL_EXTENSION_METHODS],
      notifications: [...OPTIONAL_EXTENSION_NOTIFICATIONS],
      optedOutNotifications: optOut,
    },
  };
}

function pickKnown(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of KNOWN_OPTIONS) if (raw && key in raw) picked[key] = raw[key];
  return picked;
}

/** The error for a request method this server does not implement. */
export function unsupportedMethodError(method: string): AcpError {
  return new AcpError(AcpErrorCode.MethodNotFound, `Method not found: ${method}`, {
    reason: "unsupported_method",
    method,
  });
}

/** The error for an experimental method called without the opt-in. */
export function experimentalOptInRequiredError(method: string): AcpError {
  return new AcpError(
    AcpErrorCode.MethodNotFound,
    `Method ${method} is experimental: set _meta.orvlet.experimentalApi to true in initialize.`,
    { reason: "experimental_opt_in_required", method },
  );
}

/** True for a request method of the extension surface. */
export function isExtensionMethod(method: string): boolean {
  return (
    (STABLE_EXTENSION_METHODS as readonly string[]).includes(method) ||
    (EXPERIMENTAL_EXTENSION_METHODS as readonly string[]).includes(method)
  );
}

export function isExperimentalMethod(method: string): boolean {
  return (EXPERIMENTAL_EXTENSION_METHODS as readonly string[]).includes(method);
}

/** The `initialize` answer: the ACP capabilities Orvlet offers plus the negotiated `_meta.orvlet` (specs/acp.md). */
export function initializeResult(serverVersion: string, orvlet: Record<string, unknown>) {
  return {
    _meta: { orvlet },
    protocolVersion: ACP_PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      mcpCapabilities: { http: true, sse: true },
      sessionCapabilities: { list: {}, resume: {}, close: {} },
      _meta: { acpSchemaVersion: ACP_SCHEMA_VERSION_V135 },
    },
    agentInfo: { name: "orvlet", title: "Orvlet", version: serverVersion },
    authMethods: [],
  };
}
