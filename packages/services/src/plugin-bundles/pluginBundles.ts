import { ServiceChannels, type OrvletPluginContentReview, type PluginSyncComponentType, type PluginSyncImportResult } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * Signed plugin bundles (specs/plugin-bundles.md): export installed user plugins to one file the
 * user passes on, and import such a file after its signature is verified. Nothing is uploaded.
 */
export interface PluginBundleSigningKeyInfo {
  fingerprint: string;
}

export interface PluginBundlePluginInfo {
  name: string;
  pluginId: string;
  version?: string;
  description?: string;
  componentTypes: PluginSyncComponentType[];
}

export interface PluginBundleInspection {
  /** Install exactly these reviewed bytes with `importBundle({ inspectionId, contentReviewDigest })` (valid for 15 minutes). */
  inspectionId: string;
  /** SHA-256 of the signed archive that was reviewed. */
  contentDigest: string;
  fingerprint: string;
  /** The user accepted a bundle signed with this key before. */
  known: boolean;
  signedAt: string;
  plugins: PluginBundlePluginInfo[];
  contentReview: OrvletPluginContentReview;
  /** Digest of the findings/coverage shown to the user; required for one-use acceptance. */
  contentReviewDigest: string;
}

/** The bundle bytes, or a file the user picked with the native file picker (read by the Host). */
export type PluginBundleSource = { bundle: Uint8Array; filePath?: never } | { filePath: string; bundle?: never };

export interface IPluginBundleService {
  getSigningKey(): Promise<PluginBundleSigningKeyInfo | null>;
  /** Replaces the signing key (after the user confirmed). */
  createSigningKey(): Promise<PluginBundleSigningKeyInfo>;
  exportBundle(params: { pluginIds: string[] }): Promise<{ bundle: Uint8Array; fingerprint: string; pluginNames: string[] }>;
  /** Verifies the signature and lists the plugins; refuses unsigned, changed or malformed bundles. */
  inspectBundle(params: PluginBundleSource): Promise<PluginBundleInspection>;
  /**
   * Installs the exact bytes that were inspected (kept by the Host under `inspectionId`, so a file
   * replaced after the review is never installed), verifies them again, and records the key.
   */
  importBundle(params: { inspectionId: string; contentReviewDigest: string }): Promise<PluginSyncImportResult & { fingerprint: string }>;
  discardBundleReview(params: { inspectionId: string }): Promise<void>;
}

export const IPluginBundleService = createServiceDescriptor<IPluginBundleService>(ServiceChannels.PluginBundles);
