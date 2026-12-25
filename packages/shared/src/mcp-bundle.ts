/**
 * MCP Bundle (.mcpb, formerly .dxt) contracts shared by the Local Host and the renderer.
 * The format is the public MCPB manifest (github.com/modelcontextprotocol/mcpb, manifest versions
 * 0.1–0.4). Behavior is specified in specs/mcp-bundles.md.
 */
import { z } from "zod";

export const MCP_BUNDLE_MANIFEST_VERSIONS = ["0.1", "0.2", "0.3", "0.4"] as const;
export type McpBundleManifestVersion = (typeof MCP_BUNDLE_MANIFEST_VERSIONS)[number];

export const MCP_BUNDLE_SERVER_TYPES = ["node", "python", "binary", "uv"] as const;
export type McpBundleServerType = (typeof MCP_BUNDLE_SERVER_TYPES)[number];

export const MCP_BUNDLE_PLATFORMS = ["darwin", "win32", "linux"] as const;
export type McpBundlePlatform = (typeof MCP_BUNDLE_PLATFORMS)[number];

export const MCP_BUNDLE_FILE_EXTENSIONS = [".mcpb", ".dxt"] as const;

/** Server names Orvlet uses for built-in servers; a bundle cannot take them. */
export const MCP_BUNDLE_RESERVED_SERVER_NAMES: ReadonlySet<string> = new Set([
  "node_repl",
  "apple_data",
  "computer-use",
]);

/** Credential-service key prefix for sensitive bundle settings; closed to renderer credential RPC. */
export const MCP_BUNDLE_CREDENTIAL_PREFIX = "mcp-bundle:";

const KNOWN_TOP_LEVEL_FIELDS = new Set([
  "$schema",
  "dxt_version",
  "manifest_version",
  "name",
  "display_name",
  "version",
  "description",
  "long_description",
  "author",
  "repository",
  "homepage",
  "documentation",
  "support",
  "icon",
  "icons",
  "screenshots",
  "localization",
  "server",
  "tools",
  "tools_generated",
  "prompts",
  "prompts_generated",
  "keywords",
  "license",
  "privacy_policies",
  "compatibility",
  "user_config",
  "_meta",
]);

const text = (max: number) => z.string().max(max);
const stringRecord = z.record(z.string().min(1).max(256), z.string().max(32_768));

const mcpConfigBaseSchema = z.object({
  command: z.string().trim().min(1).max(4096),
  args: z.array(z.string().max(32_768)).max(256).optional(),
  env: stringRecord.optional(),
});

const mcpConfigSchema = mcpConfigBaseSchema.extend({
  platform_overrides: z
    .record(
      z.string(),
      z.object({
        command: z.string().trim().min(1).max(4096).optional(),
        args: z.array(z.string().max(32_768)).max(256).optional(),
        env: stringRecord.optional(),
      }),
    )
    .optional(),
});

const userConfigValueSchema = z.union([
  z.string().max(32_768),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(32_768)).max(256),
]);

export const mcpBundleUserConfigOptionSchema = z.object({
  type: z.enum(["string", "number", "boolean", "directory", "file"]),
  title: text(256).min(1),
  description: text(4096).optional(),
  required: z.boolean().optional(),
  default: userConfigValueSchema.optional(),
  multiple: z.boolean().optional(),
  sensitive: z.boolean().optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
});
export type McpBundleUserConfigOption = z.infer<typeof mcpBundleUserConfigOptionSchema>;

const namedEntrySchema = z.object({
  name: text(256).min(1),
  description: text(4096).optional(),
});

export const mcpBundleManifestSchema = z
  .object({
    manifest_version: z.string().optional(),
    dxt_version: z.string().optional(),
    name: text(256).trim().min(1),
    display_name: text(256).optional(),
    version: text(128).trim().min(1),
    description: text(4096),
    long_description: text(65_536).optional(),
    author: z.object({
      name: text(256).min(1),
      email: text(256).optional(),
      url: text(2048).optional(),
    }),
    repository: z.object({ type: text(64), url: text(2048) }).optional(),
    homepage: text(2048).optional(),
    documentation: text(2048).optional(),
    support: text(2048).optional(),
    server: z.object({
      type: z.enum(MCP_BUNDLE_SERVER_TYPES),
      entry_point: text(1024).trim().min(1),
      mcp_config: mcpConfigSchema.optional(),
    }),
    tools: z.array(namedEntrySchema).max(1000).optional(),
    tools_generated: z.boolean().optional(),
    prompts: z
      .array(namedEntrySchema.extend({ arguments: z.array(text(256)).optional(), text: text(65_536).optional() }))
      .max(1000)
      .optional(),
    prompts_generated: z.boolean().optional(),
    keywords: z.array(text(128)).max(100).optional(),
    license: text(256).optional(),
    privacy_policies: z.array(text(2048)).max(50).optional(),
    compatibility: z
      .object({
        platforms: z.array(z.enum(MCP_BUNDLE_PLATFORMS)).optional(),
        runtimes: z
          .object({ node: text(256).optional(), python: text(256).optional() })
          .optional(),
      })
      .catchall(z.unknown())
      .optional(),
    user_config: z
      .record(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/u), mcpBundleUserConfigOptionSchema)
      .optional(),
  })
  .catchall(z.unknown());
export type McpBundleManifest = z.infer<typeof mcpBundleManifestSchema>;

export type McpBundleManifestParseResult =
  | { ok: true; manifest: McpBundleManifest; manifestVersion: McpBundleManifestVersion; warnings: string[] }
  | { ok: false; errors: string[] };

function isManifestVersion(value: unknown): value is McpBundleManifestVersion {
  return typeof value === "string" && (MCP_BUNDLE_MANIFEST_VERSIONS as readonly string[]).includes(value);
}

/** Validates a parsed `manifest.json` value against the public MCPB manifest format. */
export function parseMcpBundleManifest(raw: unknown): McpBundleManifestParseResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ["manifest.json must contain a JSON object"] };
  }
  const record = raw as Record<string, unknown>;
  const declaredVersion = record.manifest_version ?? record.dxt_version;
  if (declaredVersion === undefined) {
    return { ok: false, errors: ["manifest_version: required (or the deprecated dxt_version)"] };
  }
  if (!isManifestVersion(declaredVersion)) {
    return {
      ok: false,
      errors: [
        `manifest_version: unsupported version ${JSON.stringify(declaredVersion)} (supported: ${MCP_BUNDLE_MANIFEST_VERSIONS.join(", ")})`,
      ],
    };
  }
  const parsed = mcpBundleManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.slice(0, 20).map((issue) => {
        const path = issue.path.map(String).join(".") || "manifest";
        return `${path}: ${issue.message}`;
      }),
    };
  }
  const manifest = parsed.data;
  const errors: string[] = [];
  if (manifest.server.type === "uv" && Number(declaredVersion) < 0.4) {
    errors.push(`server.type: "uv" requires manifest_version 0.4 or later`);
  }
  if (manifest.server.type !== "uv" && !manifest.server.mcp_config) {
    errors.push("server.mcp_config: required for node, python and binary servers");
  }
  for (const [key, option] of Object.entries(manifest.user_config ?? {})) {
    if (option.sensitive && option.type !== "string") {
      errors.push(`user_config.${key}.sensitive: only string settings can be sensitive`);
    }
    if (option.multiple && option.type !== "directory" && option.type !== "file") {
      errors.push(`user_config.${key}.multiple: only file and directory settings can take several values`);
    }
    if (option.min !== undefined && option.max !== undefined && option.min > option.max) {
      errors.push(`user_config.${key}: min is greater than max`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  const warnings = Object.keys(record)
    .filter((key) => !KNOWN_TOP_LEVEL_FIELDS.has(key))
    .map((key) => `Unknown manifest field ignored: ${key}`);
  return { ok: true, manifest, manifestVersion: declaredVersion, warnings };
}

/** Bundle id and MCP server name derived from the manifest `name`. */
export function toMcpBundleId(name: string): string {
  const id = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/u, "");
  return id || "bundle";
}

export function mcpBundleCredentialKey(bundleId: string, configKey: string): string {
  return `${MCP_BUNDLE_CREDENTIAL_PREFIX}${bundleId}:${configKey}`;
}

/** Placeholder written into a server entry in place of a secret value. */
export function formatMcpCredentialReference(credentialKey: string): string {
  return `\${orvlet_credential:${credentialKey}}`;
}

export const MCP_CREDENTIAL_REFERENCE_PATTERN = /\$\{orvlet_credential:([A-Za-z0-9:._-]{1,300})\}/gu;

// ── Values exchanged with the renderer ──

export type McpBundleUserConfigValue = string | number | boolean | string[];

export type McpBundleSignatureStatus = "unsigned" | "signed" | "self-signed" | "untrusted" | "invalid";

export interface McpBundleSignature {
  status: McpBundleSignatureStatus;
  publisher?: string;
  issuer?: string;
  validFrom?: string;
  validTo?: string;
  fingerprintSha256?: string;
  /** Why a signature is invalid or untrusted, in English. */
  reason?: string;
}

/**
 * Whether an update comes from a different signer than the installed bundle (specs/mcp-bundles.md,
 * "Update"). A different signature status or publisher is a different signer. For anything but a
 * CA-chained `signed` status the publisher name is chosen by whoever made the certificate, so a
 * different certificate fingerprint also counts. Stored secrets are never carried across a change.
 */
export function hasMcpBundleSignerChanged(
  previous: McpBundleSignature,
  next: McpBundleSignature,
): boolean {
  if (previous.status !== next.status) return true;
  if ((previous.publisher ?? "") !== (next.publisher ?? "")) return true;
  if (next.status !== "signed" && (previous.fingerprintSha256 ?? "") !== (next.fingerprintSha256 ?? "")) {
    return true;
  }
  return false;
}

export type McpBundleRuntimeKind = "node" | "python" | "uv";

export interface McpBundleRuntimeProbe {
  kind: McpBundleRuntimeKind;
  /** `built-in` is Orvlet's own Node runtime (Electron run as Node). */
  source: "built-in" | "path";
  /** Executable that will be started (absolute for built-in, a PATH name otherwise). */
  command: string;
  version?: string;
  available: boolean;
}

export interface McpBundleCompatibility {
  compatible: boolean;
  platform: { current: string; declared?: string[]; supported: boolean };
  runtime: {
    required: McpBundleRuntimeKind | "none";
    range?: string;
    selected?: McpBundleRuntimeProbe;
    candidates: McpBundleRuntimeProbe[];
  };
  /** Blocking problems, in English. */
  problems: string[];
  /** Non-blocking information, in English. */
  notes: string[];
}

export interface McpBundleUserConfigField {
  key: string;
  type: McpBundleUserConfigOption["type"];
  title: string;
  description?: string;
  required: boolean;
  sensitive: boolean;
  multiple: boolean;
  min?: number;
  max?: number;
  /** Default with ${HOME}-style variables expanded. */
  defaultValue?: McpBundleUserConfigValue;
}

export interface McpBundleManifestSummary {
  name: string;
  displayName?: string;
  version: string;
  manifestVersion: McpBundleManifestVersion;
  description: string;
  longDescription?: string;
  author: { name: string; email?: string; url?: string };
  license?: string;
  homepage?: string;
  repositoryUrl?: string;
  keywords: string[];
  serverType: McpBundleServerType;
  entryPoint: string;
  tools: { name: string; description?: string }[];
  toolsGenerated: boolean;
  prompts: { name: string; description?: string }[];
  promptsGenerated: boolean;
  privacyPolicies: string[];
  /** Client version constraints (e.g. claude_desktop), shown but not enforced. */
  clientConstraints: Record<string, string>;
}

export type McpBundleSource = { kind: "file"; fileName: string } | { kind: "url"; url: string };

export interface McpBundleInspection {
  inspectionId: string;
  bundleId: string;
  serverName: string;
  manifest: McpBundleManifestSummary;
  signature: McpBundleSignature;
  compatibility: McpBundleCompatibility;
  userConfig: McpBundleUserConfigField[];
  archive: { sha256: string; sizeBytes: number; fileCount: number; unpackedBytes: number };
  source: McpBundleSource;
  /** Present when a bundle with the same id is installed: this install is an update. */
  existing?: {
    version: string;
    values: Record<string, McpBundleUserConfigValue>;
    /** Stored secret keys that the update may keep; empty when the signer changed. */
    secretKeys: string[];
    /**
     * The update is signed differently (status, publisher or, when not CA-signed, certificate)
     * from the installed bundle: every secret must be entered again.
     */
    signerChanged?: { previous: McpBundleSignature };
  };
  warnings: string[];
  installable: boolean;
  /** Why the bundle cannot be installed, in English. */
  blockers: string[];
  expiresAt: string;
}

export interface McpBundleInspectRequest {
  filePath?: string;
  url?: string;
}

export interface McpBundleInstallRequest {
  inspectionId: string;
  values: Record<string, McpBundleUserConfigValue>;
  /** Sensitive values. A key left out keeps the stored secret on update. */
  secrets: Record<string, string>;
}

export interface McpBundleInstalledSummary {
  bundleId: string;
  serverName: string;
  name: string;
  displayName?: string;
  version: string;
  description: string;
  author: string;
  serverType: McpBundleServerType;
  signature: McpBundleSignature;
  source: McpBundleSource;
  installDir: string;
  installedAt: string;
  updatedAt: string;
  runtime?: { kind: McpBundleRuntimeKind; source: "built-in" | "path"; version?: string };
  tools: string[];
  /** False when the MCP server entry was removed outside the bundle manager. */
  registered: boolean;
}

export interface McpBundleInstallResult {
  bundle: McpBundleInstalledSummary;
  updatedFrom?: string;
}

export interface McpBundleListResult {
  bundles: McpBundleInstalledSummary[];
}
