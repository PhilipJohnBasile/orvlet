import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import type { IPluginSyncService } from "../plugin-sync/pluginSync.js";
import { extractPluginSyncArchive, PLUGIN_SYNC_METADATA_ARCHIVE_PATH } from "../plugin-sync/pluginSyncArchive.js";
import { readPluginManifestInfo } from "../plugin-sync/pluginSyncService.js";
import { resolvePluginSyncPathWithin } from "../plugin-sync/pluginSyncPath.js";
import type { IPluginBundleService, PluginBundleInspection, PluginBundlePluginInfo, PluginBundleSource } from "./pluginBundles.js";
import {
  contentReviewDigest,
  scanContentForReview,
  type ContentReviewScan,
} from "@orvlet/shared/node/plugin-content-review";

/**
 * `.orvletplugin` (specs/plugin-bundles.md): `ORVLETPB` + version byte 1 + big-endian uint32 length
 * of the signature JSON + the signature JSON + the plugin sync archive (tar.gz). The Ed25519
 * signature covers `orvlet-plugin-bundle:v1:<sha256 of the archive>`.
 */
export const PLUGIN_BUNDLE_MAGIC = Buffer.from("ORVLETPB", "ascii");
const BUNDLE_VERSION = 1;
const SIGNING_KEY_CREDENTIAL = "plugin-bundle:signing-key";
const MAX_SIGNATURE_BYTES = 16 * 1024;
const MAX_BUNDLE_BYTES = 60 * 1024 * 1024;
const INSPECTION_TTL_MS = 15 * 60 * 1000;
const MAX_INSPECTIONS = 4;

const signatureSchema = z
  .object({
    version: z.literal(1),
    algorithm: z.literal("ed25519"),
    publicKey: z.string().min(1).max(512),
    fingerprint: z.string(),
    contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
    signature: z.string().min(1).max(512),
    signedAt: z.string(),
  })
  .strict();

type BundleSignature = z.infer<typeof signatureSchema>;

const knownKeysSchema = z.object({ version: z.literal(1), fingerprints: z.array(z.string()) }).strict();

const storedKeySchema = z.object({ privateKey: z.string(), publicKey: z.string() }).strict();

export class PluginBundleError extends Error {}

export function keyFingerprint(publicKeyDer: Uint8Array): string {
  return createHash("sha256")
    .update(publicKeyDer)
    .digest()
    .subarray(0, 16)
    .toString("hex")
    .replace(/(..)(?!$)/g, "$1:");
}

function signedMessage(contentDigest: string): Buffer {
  return Buffer.from(`orvlet-plugin-bundle:v1:${contentDigest}`, "utf8");
}

export function encodePluginBundle(signature: BundleSignature, archive: Uint8Array): Uint8Array {
  const json = Buffer.from(JSON.stringify(signature), "utf8");
  const header = Buffer.alloc(PLUGIN_BUNDLE_MAGIC.length + 1 + 4);
  PLUGIN_BUNDLE_MAGIC.copy(header, 0);
  header.writeUInt8(BUNDLE_VERSION, PLUGIN_BUNDLE_MAGIC.length);
  header.writeUInt32BE(json.length, PLUGIN_BUNDLE_MAGIC.length + 1);
  return new Uint8Array(Buffer.concat([header, json, Buffer.from(archive)]));
}

/** Parses and verifies a bundle; throws a plain reason for anything that is not intact and signed. */
export function verifyPluginBundle(bundle: Uint8Array): { signature: BundleSignature; archive: Uint8Array } {
  const buffer = Buffer.from(bundle);
  if (buffer.length > MAX_BUNDLE_BYTES) throw new PluginBundleError("This bundle is too large.");
  const headerLength = PLUGIN_BUNDLE_MAGIC.length + 1 + 4;
  if (buffer.length < headerLength || !buffer.subarray(0, PLUGIN_BUNDLE_MAGIC.length).equals(PLUGIN_BUNDLE_MAGIC)) {
    throw new PluginBundleError("This file is not an Orvlet plugin bundle, or it is not signed.");
  }
  if (buffer.readUInt8(PLUGIN_BUNDLE_MAGIC.length) !== BUNDLE_VERSION) {
    throw new PluginBundleError("This bundle was made by a newer version of Orvlet.");
  }
  const jsonLength = buffer.readUInt32BE(PLUGIN_BUNDLE_MAGIC.length + 1);
  if (jsonLength === 0 || jsonLength > MAX_SIGNATURE_BYTES || headerLength + jsonLength > buffer.length) {
    throw new PluginBundleError("This bundle is damaged.");
  }
  let signature: BundleSignature;
  try {
    signature = signatureSchema.parse(JSON.parse(buffer.subarray(headerLength, headerLength + jsonLength).toString("utf8")));
  } catch {
    throw new PluginBundleError("This bundle's signature is damaged.");
  }
  const archive = new Uint8Array(buffer.subarray(headerLength + jsonLength));
  const digest = createHash("sha256").update(archive).digest("hex");
  const publicKeyDer = Buffer.from(signature.publicKey, "base64");
  let valid = false;
  try {
    const publicKey = createPublicKey({ key: publicKeyDer, format: "der", type: "spki" });
    valid =
      digest === signature.contentDigest &&
      keyFingerprint(publicKeyDer) === signature.fingerprint &&
      verify(null, signedMessage(signature.contentDigest), publicKey, Buffer.from(signature.signature, "base64"));
  } catch {
    valid = false;
  }
  if (!valid) throw new PluginBundleError("This bundle was changed after it was signed.");
  return { signature, archive };
}

export interface PluginBundleServiceOptions {
  pluginSync: Pick<IPluginSyncService, "exportPluginsArchive" | "importPluginsArchive">;
  credentialStore: { load(key: string): Promise<string | null>; save(key: string, value: string): Promise<void> };
  rootDir: string | (() => string);
  now?: () => Date;
}

export function createPluginBundleService(options: PluginBundleServiceOptions): IPluginBundleService {
  const now = options.now ?? (() => new Date());
  const rootDir = () => (typeof options.rootDir === "string" ? options.rootDir : options.rootDir());
  const knownKeysPath = () => join(rootDir(), "known-keys.json");

  async function loadKey(): Promise<{ privateKeyDer: Buffer; publicKeyDer: Buffer } | null> {
    const raw = await options.credentialStore.load(SIGNING_KEY_CREDENTIAL);
    if (!raw) return null;
    let parsed: ReturnType<typeof storedKeySchema.safeParse>;
    try {
      parsed = storedKeySchema.safeParse(JSON.parse(raw));
    } catch {
      return null;
    }
    if (!parsed.success) return null;
    return { privateKeyDer: Buffer.from(parsed.data.privateKey, "base64"), publicKeyDer: Buffer.from(parsed.data.publicKey, "base64") };
  }

  async function createKey() {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privateKeyDer = privateKey.export({ format: "der", type: "pkcs8" });
    const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
    // Fails closed when OS-backed secure storage is unavailable: there is no unsigned export.
    await options.credentialStore.save(
      SIGNING_KEY_CREDENTIAL,
      JSON.stringify({ privateKey: privateKeyDer.toString("base64"), publicKey: publicKeyDer.toString("base64") }),
    );
    return { privateKeyDer, publicKeyDer };
  }

  async function readKnown(): Promise<string[]> {
    try {
      return knownKeysSchema.parse(JSON.parse(await readFile(knownKeysPath(), "utf8"))).fingerprints;
    } catch {
      return [];
    }
  }

  async function rememberKnown(fingerprint: string): Promise<void> {
    const known = await readKnown();
    if (known.includes(fingerprint)) return;
    await mkdir(dirname(knownKeysPath()), { recursive: true, mode: 0o700 });
    const temp = `${knownKeysPath()}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify({ version: 1, fingerprints: [...known, fingerprint] })}\n`, { mode: 0o600 });
    await rename(temp, knownKeysPath());
  }

  const inspections = new Map<string, {
    bytes: Uint8Array;
    expiresAt: number;
    contentReviewDigest: string;
    contentReview: PluginBundleInspection["contentReview"];
  }>();
  function pruneInspections() {
    const time = Date.now();
    for (const [id, entry] of inspections) if (entry.expiresAt <= time) inspections.delete(id);
  }

  async function readSource(source: PluginBundleSource): Promise<Uint8Array> {
    if (source.bundle) {
      if (source.bundle.byteLength > MAX_BUNDLE_BYTES) throw new PluginBundleError("This bundle is too large.");
      return new Uint8Array(source.bundle);
    }
    if (typeof source.filePath !== "string" || !isAbsolute(source.filePath)) throw new PluginBundleError("Choose a bundle file.");
    const info = await stat(source.filePath).catch(() => null);
    if (!info?.isFile()) throw new PluginBundleError("The bundle file does not exist.");
    if (info.size > MAX_BUNDLE_BYTES) throw new PluginBundleError("This bundle is too large.");
    return new Uint8Array(await readFile(source.filePath));
  }

  async function listPlugins(archive: Uint8Array): Promise<{
    plugins: PluginBundlePluginInfo[];
    scans: Array<{ id: string; scan: ContentReviewScan }>;
  }> {
    const temp = join(tmpdir(), `orvlet-plugin-bundle-${randomUUID()}`);
    try {
      await extractPluginSyncArchive(archive, temp, { maxExtractedBytes: MAX_BUNDLE_BYTES });
      const metadata = JSON.parse(await readFile(join(temp, PLUGIN_SYNC_METADATA_ARCHIVE_PATH), "utf8")) as {
        plugins?: Array<{ directoryName?: unknown }>;
      };
      const plugins: PluginBundlePluginInfo[] = [];
      const scans: Array<{ id: string; scan: ContentReviewScan }> = [];
      for (const entry of metadata.plugins ?? []) {
        if (typeof entry.directoryName !== "string") continue;
        const pluginRoot = resolvePluginSyncPathWithin(temp, entry.directoryName);
        const manifest = await readPluginManifestInfo(pluginRoot);
        if (!manifest) throw new PluginBundleError(`A plugin in this bundle has no manifest (${entry.directoryName}).`);
        let scan: ContentReviewScan;
        try {
          scan = await scanContentForReview(pluginRoot);
        } catch {
          scan = {
            digest: contentReviewDigest([]),
            complete: false,
            files: [],
            findings: [],
            issues: [{ path: ".", reason: "Cannot inspect stable regular directory" }],
          };
        }
        scans.push({ id: manifest.pluginId, scan });
        plugins.push({
          name: manifest.name,
          pluginId: manifest.pluginId,
          ...(manifest.version ? { version: manifest.version } : {}),
          ...(manifest.description ? { description: manifest.description } : {}),
          componentTypes: manifest.componentTypes,
        });
      }
      if (plugins.length === 0) throw new PluginBundleError("This bundle contains no plugins.");
      return { plugins, scans };
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  return {
    async getSigningKey() {
      const key = await loadKey();
      return key ? { fingerprint: keyFingerprint(key.publicKeyDer) } : null;
    },

    async createSigningKey() {
      const key = await createKey();
      return { fingerprint: keyFingerprint(key.publicKeyDer) };
    },

    async exportBundle(params) {
      if (!Array.isArray(params.pluginIds) || params.pluginIds.length === 0) throw new PluginBundleError("Choose at least one plugin.");
      const exported = await options.pluginSync.exportPluginsArchive({ pluginIds: params.pluginIds });
      const key = (await loadKey()) ?? (await createKey());
      const archive = exported.archive;
      const contentDigest = createHash("sha256").update(archive).digest("hex");
      const privateKey = createPrivateKey({ key: key.privateKeyDer, format: "der", type: "pkcs8" });
      const signature: BundleSignature = {
        version: 1,
        algorithm: "ed25519",
        publicKey: key.publicKeyDer.toString("base64"),
        fingerprint: keyFingerprint(key.publicKeyDer),
        contentDigest,
        signature: sign(null, signedMessage(contentDigest), privateKey).toString("base64"),
        signedAt: now().toISOString(),
      };
      return {
        bundle: encodePluginBundle(signature, archive),
        fingerprint: signature.fingerprint,
        pluginNames: exported.plugins.map((plugin) => plugin.name),
      };
    },

    async inspectBundle(params): Promise<PluginBundleInspection> {
      const bytes = await readSource(params);
      const { signature, archive } = verifyPluginBundle(bytes);
      const inspectionId = randomUUID();
      const { plugins, scans } = await listPlugins(archive);
      const reviewDigest = contentReviewDigest(scans.map(({ id, scan }) => ({ id, scan })));
      const contentReview: PluginBundleInspection["contentReview"] = {
        reviewId: inspectionId,
        expiresAt: Date.now() + INSPECTION_TTL_MS,
        complete: scans.every(({ scan }) => scan.complete),
        plugins: scans.map(({ id, scan }) => ({ id, ...scan })),
      };
      pruneInspections();
      inspections.set(inspectionId, {
        bytes,
        expiresAt: contentReview.expiresAt,
        contentReviewDigest: reviewDigest,
        contentReview,
      });
      while (inspections.size > MAX_INSPECTIONS) inspections.delete(inspections.keys().next().value!);
      return {
        inspectionId,
        contentDigest: signature.contentDigest,
        fingerprint: signature.fingerprint,
        known: (await readKnown()).includes(signature.fingerprint),
        signedAt: signature.signedAt,
        plugins,
        contentReview,
        contentReviewDigest: reviewDigest,
      };
    },

    async importBundle(params) {
      pruneInspections();
      const kept = inspections.get(params.inspectionId);
      if (!kept) throw new PluginBundleError("Review the bundle again: this review has expired.");
      if (!kept.contentReview.complete || params.contentReviewDigest !== kept.contentReviewDigest) {
        throw new PluginBundleError("Acknowledge the complete content review before installing this bundle.");
      }
      inspections.delete(params.inspectionId);
      const bytes = kept.bytes;
      const { signature, archive } = verifyPluginBundle(bytes);
      const { scans } = await listPlugins(archive);
      const currentReviewDigest = contentReviewDigest(scans.map(({ id, scan }) => ({ id, scan })));
      if (!scans.every(({ scan }) => scan.complete) || currentReviewDigest !== kept.contentReviewDigest) {
        throw new PluginBundleError("Bundle content changed after review. Review it again.");
      }
      const result = await options.pluginSync.importPluginsArchive({ archive });
      await rememberKnown(signature.fingerprint);
      return { ...result, fingerprint: signature.fingerprint };
    },

    async discardBundleReview(params) {
      inspections.delete(params.inspectionId);
    },
  };
}
