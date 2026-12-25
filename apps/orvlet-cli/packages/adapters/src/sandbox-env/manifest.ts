// Portable sandbox environment manifest (specs/portable-sandbox-environments.md): strict runtime
// schema, canonical digest and the derived credential-broker rules. Pure apart from hashing.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import { credentialBrokerRuleSchema, type CredentialBrokerRule } from "@orvlet/shared/credential-broker";
import { normalizeNetworkHostPattern } from "@orvlet/shared/command-sandbox";

/** Instance folders a manifest path may not name or enter. */
const RESERVED_TOP_LEVEL = new Set(["meta", "mounts", "bundles", "tmp"]);

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u, "must be a lower-case SHA-256 hex digest");
const absolutePathSchema = z
  .string()
  .min(2)
  .max(4096)
  .refine((value) => value.startsWith("/") && !value.includes("\0"), "must be an absolute path");

/** A relative path inside the instance's work folder: normalized, no `..`, not reserved. */
const relativePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => {
    if (value.startsWith("/") || value.includes("\0") || value.includes("\\")) return false;
    const normalized = posix.normalize(value);
    if (normalized !== value.replace(/\/+$/u, "") || normalized === "." || normalized.startsWith("..")) return false;
    return !normalized.split("/").some((segment) => segment === ".." || segment === "." || segment === "");
  }, "must be a normalized relative path without .. segments");

const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u, "must be 1-40 lower-case letters, digits and -");

const hostSchema = z
  .string()
  .min(1)
  .max(255)
  .transform((value, context) => {
    const normalized = normalizeNetworkHostPattern(value);
    if (!normalized) {
      context.addIssue({ code: "custom", message: `"${value}" is not a host name, IP address or *.example.com pattern` });
      return z.NEVER;
    }
    return normalized;
  });

export const sandboxEnvManifestSchema = z
  .object({
    version: z.literal(1),
    name: nameSchema,
    setupRevision: z.string().min(1).max(200),
    execution: z
      .object({
        network: z.enum(["off", "allowlist"]),
        allowedHosts: z.array(hostSchema).max(64).default([]),
        resources: z
          .object({
            timeoutSeconds: z.number().int().min(1).max(86_400).default(600),
            cpuSeconds: z.number().int().min(1).max(86_400).optional(),
            maxFileBytes: z.number().int().min(1024).max(64 * 1024 * 1024 * 1024).optional(),
            maxOutputBytes: z.number().int().min(1024).max(64 * 1024 * 1024).default(1024 * 1024),
          })
          .strict()
          .default({ timeoutSeconds: 600, maxOutputBytes: 1024 * 1024 }),
      })
      .strict(),
    mounts: z
      .array(
        z
          .object({ name: nameSchema, source: absolutePathSchema, access: z.enum(["read-only", "read-write"]) })
          .strict(),
      )
      .max(16)
      .default([]),
    staged: z
      .array(z.object({ source: absolutePathSchema, target: relativePathSchema, sha256: sha256Schema }).strict())
      .max(256)
      .default([]),
    bundles: z
      .array(
        z
          .object({ kind: z.enum(["skill", "package"]), name: nameSchema, source: absolutePathSchema, sha256: sha256Schema })
          .strict(),
      )
      .max(32)
      .default([]),
    secrets: z.array(credentialBrokerRuleSchema).max(16).default([]),
    artifacts: z.array(relativePathSchema).min(1).max(64),
    cachePaths: z.array(relativePathSchema).max(16).default([]),
    sessionState: z
      .object({ retainSnapshots: z.number().int().min(1).max(50).default(5) })
      .strict()
      .default({ retainSnapshots: 5 }),
    inference: z.object({ provider: z.string().min(1).max(200).nullable().default(null) }).strict().default({ provider: null }),
  })
  .strict()
  .superRefine((manifest, context) => {
    const unique = (values: string[], label: string) => {
      if (new Set(values).size !== values.length) context.addIssue({ code: "custom", message: `${label} must be unique` });
    };
    unique(manifest.mounts.map((mount) => mount.name), "mount names");
    unique(manifest.bundles.map((bundle) => `${bundle.kind}/${bundle.name}`), "bundle names");
    unique(manifest.secrets.map((secret) => secret.name), "secret names");
    unique(manifest.staged.map((entry) => entry.target), "staged targets");
    for (const path of [...manifest.staged.map((entry) => entry.target), ...manifest.artifacts, ...manifest.cachePaths]) {
      if (RESERVED_TOP_LEVEL.has(path.split("/")[0]!)) {
        context.addIssue({ code: "custom", message: `${path} is inside a reserved instance folder` });
      }
    }
    for (const entry of manifest.staged) {
      if (manifest.artifacts.some((artifact) => overlaps(artifact, entry.target))) {
        context.addIssue({ code: "custom", message: `staged target ${entry.target} overlaps an artifact; staged inputs are reinstalled from their pinned source` });
      }
    }
    for (const cache of manifest.cachePaths) {
      if (manifest.artifacts.some((artifact) => overlaps(artifact, cache))) {
        context.addIssue({ code: "custom", message: `cache path ${cache} overlaps an artifact` });
      }
    }
    if (manifest.secrets.length > 0 && manifest.execution.network !== "allowlist") {
      context.addIssue({ code: "custom", message: "secrets require execution.network \"allowlist\"" });
    }
    if (manifest.execution.network === "off" && manifest.execution.allowedHosts.length > 0) {
      context.addIssue({ code: "custom", message: "allowedHosts require execution.network \"allowlist\"" });
    }
  });

export type SandboxEnvManifest = z.infer<typeof sandboxEnvManifestSchema>;

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Parses manifest JSON text; errors name the first problems without echoing values. */
export function parseSandboxEnvManifest(text: string): SandboxEnvManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("The manifest is not valid JSON.");
  }
  const parsed = sandboxEnvManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`)
      .join("; ");
    throw new Error(`The manifest is invalid: ${issues}`);
  }
  return parsed.data;
}

/** JSON with object keys sorted at every level (arrays keep their order). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Digest the user approves: SHA-256 of the validated manifest's canonical JSON. */
export function manifestDigest(manifest: SandboxEnvManifest): string {
  return sha256Hex(canonicalJson(manifest));
}

export function brokerRules(manifest: SandboxEnvManifest): CredentialBrokerRule[] {
  return manifest.secrets.map((secret) => ({ ...secret }));
}

/** The caller's environment variable holding a secret (the plain CLI's broker source). */
export function secretEnvName(name: string): string {
  return `ORVLET_BROKER_SECRET_${name.toUpperCase().replace(/-/gu, "_")}`;
}

/** Secret values from the caller's environment; throws naming the first missing secret. */
export function requireSecrets(manifest: SandboxEnvManifest, env: NodeJS.ProcessEnv): Map<string, string> {
  const values = new Map<string, string>();
  for (const secret of manifest.secrets) {
    const value = env[secretEnvName(secret.name)];
    if (!value) {
      throw new Error(`No secret is available for "${secret.name}" (${secretEnvName(secret.name)} is not set). Nothing was changed.`);
    }
    values.set(secret.name, value);
  }
  return values;
}

/** What changed between two manifests that makes the instance's caches and installs stale. */
export function setupChanged(previous: SandboxEnvManifest, next: SandboxEnvManifest): boolean {
  return (
    previous.setupRevision !== next.setupRevision ||
    canonicalJson(previous.bundles) !== canonicalJson(next.bundles) ||
    canonicalJson(previous.staged) !== canonicalJson(next.staged) ||
    canonicalJson(previous.execution.network) !== canonicalJson(next.execution.network) ||
    canonicalJson(previous.execution.allowedHosts) !== canonicalJson(next.execution.allowedHosts) ||
    canonicalJson(previous.secrets) !== canonicalJson(next.secrets)
  );
}
