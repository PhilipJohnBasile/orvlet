// Encrypted local storage on the Local Host (specs/encrypted-storage.md). The renderer reads the
// status and asks for changes; the key never leaves the Host except to its own agents.
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface EncryptedStorageConversionStatus {
  direction: "encrypt" | "decrypt";
  running: boolean;
  done: number;
  total: number;
  step: string;
  lastError?: string;
}

export interface EncryptedStorageStatus {
  mode: "plaintext" | "encrypted";
  encryptTitles: boolean;
  /** Encrypted mode with the key in memory; plaintext mode needs no key and reports true. */
  keyAvailable: boolean;
  conversion: EncryptedStorageConversionStatus | null;
}

/** Artifact and review encryption (specs/encrypted-storage.md, "Artifact and review encryption"). */
export interface ArtifactEncryptionScopesSelection {
  /** Artifact version objects, manifests, index, thumbnails and live data. */
  artifacts: boolean;
  /** Review comment files. */
  reviewComments: boolean;
}

export interface ArtifactEncryptionConversionStatus {
  reason: "encrypt" | "decrypt" | "rotate";
  running: boolean;
  done: number;
  total: number;
  lastError?: string;
}

export interface ArtifactEncryptionStatus {
  mode: "plaintext" | "encrypted";
  scopes: ArtifactEncryptionScopesSelection;
  /** Encrypted (or converting) with the key in the Host's memory; plaintext with nothing pending is true. */
  keyAvailable: boolean;
  /** Identifier of the current key (not secret: every sealed file names it). */
  keyId?: string;
  keyCreatedAt?: number;
  conversion: ArtifactEncryptionConversionStatus | null;
}

export interface IEncryptedStorageService {
  getStatus(): Promise<EncryptedStorageStatus>;
  /** Creates the key in the Keychain-backed credential store and encrypts existing data in place. */
  enable(request: { encryptTitles: boolean }): Promise<EncryptedStorageStatus>;
  /** Decrypts everything, then deletes the key. */
  disable(): Promise<EncryptedStorageStatus>;
  /** Continues an interrupted or failed conversion. */
  resume(): Promise<EncryptedStorageStatus>;
  readonly onDidChangeStatus: Event<EncryptedStorageStatus>;

  getArtifactStatus(): Promise<ArtifactEncryptionStatus>;
  /** Creates the artifact key (first time) and converges the selected stores to encrypted; also changes the selection. */
  enableArtifactEncryption(request: { scopes: ArtifactEncryptionScopesSelection }): Promise<ArtifactEncryptionStatus>;
  /** Decrypts every artifact and review file, then deletes the artifact keyring. */
  disableArtifactEncryption(): Promise<ArtifactEncryptionStatus>;
  /** New key; every file is sealed again with it, then the old key is removed. */
  rotateArtifactKey(): Promise<ArtifactEncryptionStatus>;
  resumeArtifactConversion(): Promise<ArtifactEncryptionStatus>;
  readonly onDidChangeArtifactStatus: Event<ArtifactEncryptionStatus>;
}

export const IEncryptedStorageService = createServiceDescriptor<IEncryptedStorageService>(
  ServiceChannels.EncryptedStorage,
);
