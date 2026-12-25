// Optional, user-initiated OTLP/HTTP export to a receiver the user owns (row 3129;
// specs/task-run-trace-export.md, "Optional OTLP HTTP export"). Off by default. Endpoints are stored
// locally; header values live in the Host's credential store. Payloads contain only aggregate usage
// data that the local support bundle already allows, and every string passes the shared secret
// redaction. Nothing here performs I/O or contacts a receiver.
import { z } from "zod";

export * from "./otlp-export-payload.js";

export const OTLP_EXPORT_SIGNALS = ["traces", "metrics"] as const;
export type OtlpExportSignal = (typeof OTLP_EXPORT_SIGNALS)[number];
export const otlpExportSignalSchema = z.enum(OTLP_EXPORT_SIGNALS);

export const OTLP_EXPORT_SETTINGS_VERSION = 1 as const;
export const OTLP_EXPORT_MAX_ENDPOINTS = 8;
export const OTLP_EXPORT_MAX_HEADERS = 8;
export const OTLP_EXPORT_HEADER_VALUE_MAX_CHARS = 4_096;
export const OTLP_EXPORT_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Credential store key prefix. The exporter scopes a value to its endpoint origin:
 * `otlp-export:<endpoint id>:<encoded origin>:<lower-case header name>`.
 */
export const OTLP_EXPORT_CREDENTIAL_PREFIX = "otlp-export:";

const endpointIdPattern = /^[A-Za-z0-9-]{8,64}$/u;
const headerNamePattern = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/u;
const RESERVED_HEADERS = new Set([
  "connection",
  "content-length",
  "content-type",
  "host",
  "transfer-encoding",
  "upgrade",
]);

export const otlpExportEndpointIdSchema = z
  .string()
  .regex(endpointIdPattern, "Invalid endpoint id.");
export const otlpExportHeaderNameSchema = z
  .string()
  .regex(headerNamePattern, "Use letters, digits and HTTP header punctuation only.")
  .refine(
    (name) => !RESERVED_HEADERS.has(name.toLowerCase()),
    "That header is set by the exporter.",
  );

export const otlpExportHeaderValueSchema = z
  .string()
  .max(OTLP_EXPORT_HEADER_VALUE_MAX_CHARS)
  .refine((value) => !/[\r\n]/u.test(value), "Header values cannot contain line breaks.");

/**
 * The credential-store key of one endpoint header; header names are case-insensitive. Passing the
 * saved endpoint URL scopes the value to that URL's origin, so a tampered settings file that points
 * an existing endpoint id at another host cannot attach the saved header there.
 */
export function otlpExportCredentialKey(
  endpointId: string,
  headerName: string,
  endpointUrl?: string,
): string {
  const name = headerName.trim().toLowerCase();
  if (endpointUrl === undefined) return `${OTLP_EXPORT_CREDENTIAL_PREFIX}${endpointId}:${name}`;
  let origin: string;
  try {
    origin = new URL(endpointUrl).origin;
  } catch {
    throw new Error("Cannot store a header for an invalid endpoint URL.");
  }
  return `${OTLP_EXPORT_CREDENTIAL_PREFIX}${endpointId}:${encodeURIComponent(origin)}:${name}`;
}

/** One saved endpoint. Header values are never part of this shape. */
export interface OtlpExportEndpoint {
  id: string;
  signal: OtlpExportSignal;
  url: string;
  /** Header names in the order the user entered them. */
  headers: string[];
}

export interface OtlpExportSettings {
  version: typeof OTLP_EXPORT_SETTINGS_VERSION;
  enabled: boolean;
  endpoints: OtlpExportEndpoint[];
}

export const DEFAULT_OTLP_EXPORT_SETTINGS: OtlpExportSettings = Object.freeze({
  version: OTLP_EXPORT_SETTINGS_VERSION,
  enabled: false,
  endpoints: [],
}) as OtlpExportSettings;

export const otlpExportPersistedEndpointSchema = z
  .object({
    id: otlpExportEndpointIdSchema,
    signal: otlpExportSignalSchema,
    url: z.string().max(2_048),
    headers: z.array(otlpExportHeaderNameSchema).max(OTLP_EXPORT_MAX_HEADERS),
  })
  .strict();

export const otlpExportSettingsFileSchema = z
  .object({
    version: z.literal(OTLP_EXPORT_SETTINGS_VERSION),
    enabled: z.boolean(),
    endpoints: z.array(otlpExportPersistedEndpointSchema).max(OTLP_EXPORT_MAX_ENDPOINTS),
  })
  .strict();

/** One header the user edited. `undefined` keeps the saved value; `null` or "" removes it. */
export const otlpExportHeaderUpdateSchema = z
  .object({
    name: otlpExportHeaderNameSchema,
    value: otlpExportHeaderValueSchema.nullable().optional(),
  })
  .strict();

export const otlpExportEndpointUpdateSchema = z
  .object({
    id: otlpExportEndpointIdSchema.optional(),
    signal: otlpExportSignalSchema,
    url: z.string().max(2_048),
    headers: z.array(otlpExportHeaderUpdateSchema).max(OTLP_EXPORT_MAX_HEADERS),
  })
  .strict();

export const otlpExportSettingsUpdateSchema = z
  .object({
    enabled: z.boolean(),
    endpoints: z.array(otlpExportEndpointUpdateSchema).max(OTLP_EXPORT_MAX_ENDPOINTS),
  })
  .strict();

export type OtlpExportSettingsUpdate = z.infer<typeof otlpExportSettingsUpdateSchema>;
export type OtlpExportEndpointUpdate = z.infer<typeof otlpExportEndpointUpdateSchema>;

export interface OtlpExportHeaderView {
  name: string;
  /** Whether a value is saved in the credential store; the value is never returned. */
  hasValue: boolean;
}

export interface OtlpExportEndpointView {
  id: string;
  signal: OtlpExportSignal;
  url: string;
  headers: OtlpExportHeaderView[];
}

export interface OtlpExportSettingsView {
  enabled: boolean;
  endpoints: OtlpExportEndpointView[];
  /** The local settings file, shown for diagnostics only. */
  settingsPath: string;
}

export type OtlpExportTestResult =
  | { status: "ok"; signal: OtlpExportSignal }
  | { status: "error"; problem: string };

export interface OtlpExportEndpointResult {
  endpointId: string;
  signal: OtlpExportSignal;
  ok: boolean;
  problem?: string;
}

export interface OtlpExportResult {
  ok: boolean;
  endpoints: OtlpExportEndpointResult[];
  /** Spans built for a traces endpoint, never per receiver. */
  spanCount: number;
  /** Metric data points built for a metrics endpoint, never per receiver. */
  metricCount: number;
}

export type OtlpEndpointUrlResult = { ok: true; url: string } | { ok: false; problem: string };

/**
 * Validates and normalizes an OTLP/HTTP endpoint. An origin or a bare path gets the signal's
 * `/v1/traces` or `/v1/metrics` path; a full signal path is kept. Credentials, query strings,
 * fragments and a signal path of another signal are refused.
 */
export function normalizeOtlpEndpointUrl(
  raw: string,
  signal: OtlpExportSignal,
): OtlpEndpointUrlResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, problem: "Enter the receiver's HTTP endpoint." };
  if (trimmed.length > 2_048)
    return { ok: false, problem: "The endpoint is longer than 2048 characters." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, problem: "Enter a full http:// or https:// endpoint." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, problem: "The endpoint must use http:// or https://." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, problem: "Put authentication in a header, not in the endpoint URL." };
  }
  if (parsed.search)
    return { ok: false, problem: "The endpoint cannot have a query string; use a header." };
  if (parsed.hash) return { ok: false, problem: "The endpoint cannot have a fragment." };

  const pathname = parsed.pathname.replace(/\/+$/u, "");
  const signalPath = `/v1/${signal}`;
  const otherSignal = /\/v1\/(traces|metrics|logs)$/u.exec(pathname)?.[1];
  if (otherSignal && otherSignal !== signal) {
    return {
      ok: false,
      problem: `This ${signal} endpoint cannot use the /v1/${otherSignal} path.`,
    };
  }
  if (!pathname || pathname === "/") {
    return { ok: true, url: `${parsed.protocol}//${parsed.host}${signalPath}` };
  }
  if (!pathname.endsWith(signalPath)) {
    return { ok: false, problem: `Include ${signalPath} in the endpoint path.` };
  }
  return { ok: true, url: `${parsed.protocol}//${parsed.host}${pathname}` };
}

export function serializeOtlpExportSettings(settings: OtlpExportSettings): string {
  const parsed = otlpExportSettingsFileSchema.parse(settings);
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

export function parseOtlpExportSettingsText(
  text: string,
): { ok: true; settings: OtlpExportSettings } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The OTLP export settings file is not valid JSON." };
  }
  const parsed = otlpExportSettingsFileSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: "The OTLP export settings file has an invalid shape." };
  }
  return { ok: true, settings: parsed.data };
}

function emptyExport(signal: OtlpExportSignal): string {
  return `${JSON.stringify(signal === "traces" ? { resourceSpans: [] } : { resourceMetrics: [] })}\n`;
}

/** The exact body Test sends: an OTLP export with no spans or metrics. */
export function buildEmptyOtlpExportBody(signal: OtlpExportSignal): string {
  return emptyExport(signal);
}
