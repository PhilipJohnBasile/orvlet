import { ServiceChannels } from "@orvlet/shared";
import type { SecretReferenceVerificationResult } from "@orvlet/shared/secret-providers";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * based on management services
 *
 * provided key-value The form of evidence is written.
 * The end ( host process)Responsible for encryption storage details,
 * The consumer ( renderer)Only through RPC Call, not recognizing the storage location.
 */
export interface ICredentialService {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** The stored text, never resolved: an `op://` reference stays a reference (rows 3128, 3201). Optional for fakes. */
  loadStored?(key: string): Promise<string | null>;
  /** Forgets resolved 1Password references; the next use asks 1Password again (Settings → Secrets → Refresh). */
  refreshSecretReferences?(): Promise<void>;
  /** Whether a reference resolves right now; never returns the value. */
  testSecretReference?(reference: string): Promise<boolean>;
  /** Live pre-save verification with pass/fail diagnostic; never returns or logs the secret value (Wave 1E). */
  verifySecretReference?(reference: string, options?: { fresh?: boolean }): Promise<SecretReferenceVerificationResult>;
}

export const ICredentialService = createServiceDescriptor<ICredentialService>(
  ServiceChannels.Credential,
);
