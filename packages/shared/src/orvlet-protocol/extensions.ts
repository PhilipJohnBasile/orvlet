// Settings → Extensions (specs/extensions.md): list the extensions discovered for a workspace on
// the host that runs it, and change one extension's settings. Runtime-validated on both sides.
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "../orvlet-protocol-legacy-types.js";

export const orvletExtensionsMethods = {
  list: "extensions/list",
  update: "extensions/update",
  widgets: "extensions/widgets",
  test: "extensions/test",
} as const;

/** Run one extension's offline tests (specs/extension-test-harness.md). */
export const orvletExtensionsTestParamsSchema = z
  .object({ workspace: orvletWorkspaceRefSchema, id: z.string().min(1).max(200) })
  .strict();
export type OrvletExtensionsTestParams = z.infer<typeof orvletExtensionsTestParamsSchema>;

export const orvletExtensionTestReportSchema = z
  .object({
    extension: z.string().max(64),
    files: z.array(z.string().max(500)).max(100),
    loadError: z.string().max(2_000).optional(),
    cases: z
      .array(
        z
          .object({
            file: z.string().max(500),
            name: z.string().max(200),
            passed: z.boolean(),
            message: z.string().max(2_000).optional(),
            durationMs: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(5_000),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    logs: z.array(z.string().max(2_000)).max(200),
  })
  .strict();
export type OrvletExtensionTestReport = z.infer<typeof orvletExtensionTestReportSchema>;

export const orvletExtensionsTestResultSchema = z.union([
  z.object({ ok: z.literal(true), report: orvletExtensionTestReportSchema }).strict(),
  z.object({ ok: z.literal(false), message: z.string().max(2_000) }).strict(),
]);
export type OrvletExtensionsTestResult = z.infer<typeof orvletExtensionsTestResultSchema>;

/** Status-bar widgets of the workspace's loaded extensions (specs/extensions.md, "Widgets"). */
export const orvletExtensionsWidgetsParamsSchema = z
  .object({ workspace: orvletWorkspaceRefSchema })
  .strict();
export type OrvletExtensionsWidgetsParams = z.infer<typeof orvletExtensionsWidgetsParamsSchema>;

export const orvletExtensionWidgetSchema = z
  .object({
    extensionId: z.string().min(1).max(200),
    name: z.string().min(1).max(64),
    title: z.string().min(1).max(100),
    markdown: z.string().max(4_000).optional(),
    error: z.string().max(500).optional(),
  })
  .strict();
export type OrvletExtensionWidget = z.infer<typeof orvletExtensionWidgetSchema>;

export const orvletExtensionsWidgetsResultSchema = z
  .object({ widgets: z.array(orvletExtensionWidgetSchema).max(200) })
  .strict();
export type OrvletExtensionsWidgetsResult = z.infer<typeof orvletExtensionsWidgetsResultSchema>;

export const orvletExtensionSourceSchema = z.enum(["user", "project", "plugin"]);
export type OrvletExtensionSource = z.infer<typeof orvletExtensionSourceSchema>;

export const orvletExtensionStatusSchema = z.enum([
  "loaded",
  "off",
  "failed",
  "needs-folder-trust",
  "needs-enabling",
  "changed",
  // Refused by the extension allowlist (specs/extension-allowlist.md).
  "blocked",
]);
export type OrvletExtensionStatus = z.infer<typeof orvletExtensionStatusSchema>;

export const orvletExtensionErrorSchema = z
  .object({
    at: z.number(),
    phase: z.string().max(64),
    message: z.string().max(2_000),
  })
  .strict();
export type OrvletExtensionError = z.infer<typeof orvletExtensionErrorSchema>;

// Model providers of extensions (specs/extensions-model-providers.md). Orvlet names a provider
// `ext:<extension id>:<provider id>`; the extension id is `user:<name>`, `project:<name>` or
// `plugin:<plugin id>:<name>`, and the provider id never contains ":".
export const EXTENSION_MODEL_PROVIDER_ID_PREFIX = "ext:";
/** The single reasoning level of every extension model; it is never sent to the extension. */
export const EXTENSION_MODEL_REASONING_LEVEL = "default";
export const EXTENSION_MODEL_PROVIDER_LOCAL_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
export const EXTENSION_MODEL_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const EXTENSION_ID_REGEX = /^(?:user|project|plugin:[A-Za-z0-9][A-Za-z0-9._@+-]{0,255}):[a-z0-9][a-z0-9_-]{0,47}$/u;

export function extensionModelProviderId(extensionId: string, providerId: string): string {
  return `${EXTENSION_MODEL_PROVIDER_ID_PREFIX}${extensionId}:${providerId}`;
}

/** The extension id and provider id of an extension provider id; undefined for any other id. */
export function parseExtensionModelProviderId(
  value: string,
): { extensionId: string; providerId: string } | undefined {
  if (!value.startsWith(EXTENSION_MODEL_PROVIDER_ID_PREFIX)) return undefined;
  const body = value.slice(EXTENSION_MODEL_PROVIDER_ID_PREFIX.length);
  const separator = body.lastIndexOf(":");
  if (separator <= 0) return undefined;
  const extensionId = body.slice(0, separator);
  const providerId = body.slice(separator + 1);
  if (!EXTENSION_ID_REGEX.test(extensionId) || !EXTENSION_MODEL_PROVIDER_LOCAL_ID_REGEX.test(providerId)) {
    return undefined;
  }
  return { extensionId, providerId };
}

export function isExtensionModelProviderId(value: string | null | undefined): boolean {
  return typeof value === "string" && parseExtensionModelProviderId(value) !== undefined;
}

export const orvletExtensionModelInfoSchema = z
  .object({
    id: z.string().regex(EXTENSION_MODEL_ID_REGEX),
    title: z.string().min(1).max(80),
    contextWindow: z.number().int().min(1_024).max(10_000_000),
    maxOutputTokens: z.number().int().min(1).max(1_000_000),
    tools: z.boolean(),
    images: z.boolean(),
  })
  .strict();
export type OrvletExtensionModelInfo = z.infer<typeof orvletExtensionModelInfoSchema>;

export const orvletExtensionModelProviderInfoSchema = z
  .object({
    /** The id the extension registered. */
    id: z.string().regex(EXTENSION_MODEL_PROVIDER_LOCAL_ID_REGEX),
    /** The provider id Orvlet uses in model selections: `ext:<extension id>:<id>`. */
    providerId: z.string().min(1).max(400),
    title: z.string().min(1).max(80),
    models: z.array(orvletExtensionModelInfoSchema).min(1).max(32),
    /** Allowed for the extension's current source. */
    allowed: z.boolean(),
    /** Allowed for an earlier source; off until allowed again. */
    changed: z.boolean(),
  })
  .strict();
export type OrvletExtensionModelProviderInfo = z.infer<typeof orvletExtensionModelProviderInfoSchema>;

export const orvletExtensionInfoSchema = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(64),
    source: orvletExtensionSourceSchema,
    pluginId: z.string().optional(),
    path: z.string(),
    status: orvletExtensionStatusSchema,
    enabled: z.boolean(),
    allowToolInterception: z.boolean(),
    tools: z
      .array(
        z
          .object({
            name: z.string(),
            modelName: z.string(),
            rating: z.enum(["read", "write", "exec"]),
            description: z.string(),
          })
          .strict(),
      )
      .max(200),
    commands: z.array(z.object({ name: z.string(), description: z.string() }).strict()).max(200),
    events: z.array(z.string()).max(50),
    contextProviders: z.array(z.string()).max(50),
    errors: z.array(orvletExtensionErrorSchema).max(20),
    /** Why the extension allowlist blocks it (status `blocked`). */
    blockedReason: z.string().max(1_000).optional(),
    /** Model providers it registers (specs/extensions-model-providers.md); absent from older hosts. */
    modelProviders: z.array(orvletExtensionModelProviderInfoSchema).max(4).optional(),
    /**
     * HTTP routes a plugin extension serves on 127.0.0.1 (specs/plugin-surfaces.md, "HTTP routes");
     * absent from older hosts and when there are none. Never the address or token.
     */
    routes: z
      .array(z.object({ method: z.enum(["GET", "POST"]), path: z.string().min(2).max(101) }).strict())
      .max(16)
      .optional(),
  })
  .strict();
export type OrvletExtensionInfo = z.infer<typeof orvletExtensionInfoSchema>;

export const orvletExtensionsListParamsSchema = z
  .object({ workspace: orvletWorkspaceRefSchema })
  .strict();
export type OrvletExtensionsListParams = z.infer<typeof orvletExtensionsListParamsSchema>;

export const orvletExtensionsListResultSchema = z
  .object({
    extensions: z.array(orvletExtensionInfoSchema).max(500),
    userDirectory: z.string(),
    projectDirectory: z.string().optional(),
    folderTrusted: z.boolean(),
    /** Set when the settings file cannot be read; project extensions then stay off. */
    settingsError: z.string().optional(),
  })
  .strict();
export type OrvletExtensionsListResult = z.infer<typeof orvletExtensionsListResultSchema>;

export const orvletExtensionModelProviderGrantChangeSchema = z
  .object({
    /** The provider id the extension registered. */
    id: z.string().regex(EXTENSION_MODEL_PROVIDER_LOCAL_ID_REGEX),
    /** True records the extension's current source hash; false removes the grant. */
    allowed: z.boolean(),
  })
  .strict();
export type OrvletExtensionModelProviderGrantChange = z.infer<
  typeof orvletExtensionModelProviderGrantChangeSchema
>;

export const orvletExtensionsUpdateParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    id: z.string().min(1).max(200),
    enabled: z.boolean().optional(),
    allowToolInterception: z.boolean().optional(),
    /** Allow or disallow one model provider (specs/extensions-model-providers.md, "Consent"). */
    modelProviderGrant: orvletExtensionModelProviderGrantChangeSchema.optional(),
  })
  .strict();
export type OrvletExtensionsUpdateParams = z.infer<typeof orvletExtensionsUpdateParamsSchema>;

export const orvletExtensionsUpdateResultSchema = z.union([
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), message: z.string() }).strict(),
]);
export type OrvletExtensionsUpdateResult = z.infer<typeof orvletExtensionsUpdateResultSchema>;
