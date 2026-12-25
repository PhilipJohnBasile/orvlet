/**
 * Shared credential and account type definitions.
 *
 * Secrets and provider endpoint configuration live only in the services layer, never in the shared layer.
 */

/** Message prefix of a local credential decryption failure (kept for errors created before the stable code existed). */
export const CREDENTIAL_DECRYPT_ERROR_PREFIX = "Due to failure:" as const;

/** Stable error code of a local credential decryption failure. */
export const CREDENTIAL_DECRYPT_ERROR_CODE = "ORVLET_CREDENTIAL_DECRYPT_FAILED" as const;

/** Determines whether an error comes from a local credential decryption failure. */
export function isCredentialDecryptError(error: unknown): boolean {
  const code = readCredentialErrorCode(error);
  if (code) {
    return code === CREDENTIAL_DECRYPT_ERROR_CODE;
  }

  // For backward compatibility with historical errors and cross-boundary loss codes, preserve the old payload; new errors should prefer the stable code.
  if (readCredentialErrorMessage(error).startsWith(CREDENTIAL_DECRYPT_ERROR_PREFIX)) {
    return true;
  }

  return false;
}

function readCredentialErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    return String((error as { code?: unknown }).code ?? "");
  }

  return "";
}

function readCredentialErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message?: unknown }).message ?? "");
  }

  return "";
}

/** Identifier of a provider that authenticates through an interactive OAuth flow. */
export type OAuthProviderId = string & { readonly __oauthProviderBrand?: never };

/** Structure reported when the main process routes a deep link. */
export interface OAuthStateRegistration {
  state: string;
  provider?: OAuthProviderId;
}

export interface UserInfo {
  id: string;
  username: string;
  displayName: string;
  avatarUrl?: string;
}
