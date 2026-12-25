import { z } from "zod";

/**
 * Signed model bundle for a local or private registry (row 2817, specs/model-studio-bundle-row2817.md). Pure: the
 * wire schemas and manifest rules. A bundle is a folder holding a model's files, its card, recipe and evaluations,
 * a manifest of every file's SHA-256, and an Ed25519 signature over the canonical manifest. Import re-hashes
 * every file and verifies the signature before anything appears in the library.
 */
export const STUDIO_BUNDLE_FORMAT = "orvlet.model-bundle";
export const STUDIO_BUNDLE_SUFFIX = ".orvlet-model";
export const STUDIO_REGISTRY_INDEX = "registry.json";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const relativePath = z.string().min(1).max(512).refine((value) => !value.startsWith("/") && !value.split("/").some((part) => part === ".." || part === ""), "A bundle path stays inside the bundle.");

export const bundleFileSchema = z.strictObject({
  path: relativePath,
  role: z.enum(["weights", "adapter", "config", "tokenizer", "card", "recipe", "evaluations", "other"]),
  bytes: z.number().int().nonnegative(),
  sha256,
});

export const studioBundleManifestSchema = z.strictObject({
  format: z.literal(STUDIO_BUNDLE_FORMAT),
  version: z.literal(1),
  kind: z.enum(["adapter", "model", "route", "overlay"]),
  name: z.string().min(1).max(120),
  /** The base model an adapter needs; absent for a full model. */
  baseModel: z.string().max(2048).optional(),
  createdAt: z.number().int().positive(),
  files: z.array(bundleFileSchema).min(1).max(512),
  /** What a bundle of this kind would normally hold but this one could not (for example no recipe for a downloaded model). */
  omitted: z.array(z.string().max(200)).max(16),
  signer: z.strictObject({ algorithm: z.literal("ed25519"), publicKey: z.string().min(40).max(200), fingerprint: sha256 }),
});
export type StudioBundleManifest = z.infer<typeof studioBundleManifestSchema>;

/** Canonical bytes that are signed: the manifest with sorted keys and sorted file list. */
export function canonicalManifestJson(manifest: StudioBundleManifest): string {
  const sort = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(sort) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sort(v)])) : value;
  return JSON.stringify(sort({ ...manifest, files: [...manifest.files].sort((a, b) => a.path.localeCompare(b.path)) }));
}

export const studioDestinationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("folder"), path: z.string().min(1).max(4096).startsWith("/") }),
  z.strictObject({ kind: z.literal("registry"), path: z.string().min(1).max(4096).startsWith("/") }),
]);

export const studioBundleRequestSchemas = [
  z.strictObject({
    op: z.literal("publishBundle"),
    source: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("adapter"), id: z.string().min(1).max(128) }), z.strictObject({ kind: z.literal("model"), id: z.string().min(1).max(2048) })]),
    destination: studioDestinationSchema,
  }),
  z.strictObject({ op: z.literal("inspectBundle"), path: z.string().min(1).max(4096).startsWith("/") }),
  z.strictObject({ op: z.literal("importBundle"), path: z.string().min(1).max(4096).startsWith("/"), trustSigner: z.boolean().default(false) }),
  z.strictObject({ op: z.literal("listRegistry"), path: z.string().min(1).max(4096).startsWith("/") }),
] as const;

export interface BundleInspection {
  readonly path: string;
  readonly ok: boolean;
  readonly manifest?: StudioBundleManifest;
  /** Every problem found: a changed, missing or extra file, or a bad signature. */
  readonly problems: readonly string[];
  readonly signerFingerprint?: string;
  readonly signerTrusted: boolean;
  readonly files: number;
  readonly bytes: number;
}

export interface BundleResult {
  readonly path: string;
  readonly files: number;
  readonly bytes: number;
  readonly signerFingerprint: string;
  readonly kind: "adapter" | "model" | "route" | "overlay";
  readonly name: string;
  readonly omitted: readonly string[];
  /** Where an import put the model. */
  readonly importedTo?: string;
}

export interface RegistryEntry {
  readonly name: string;
  readonly kind: "adapter" | "model" | "route" | "overlay";
  readonly bundle: string;
  readonly signerFingerprint: string;
  readonly files: number;
  readonly bytes: number;
  readonly publishedAt: number;
}
