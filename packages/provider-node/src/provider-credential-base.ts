// Pieces the provider credential write and the account reconciliation share
// (specs/provider-credentials.md, specs/provider-account-switcher.md).

/** The message deliberately excludes backend errors, which may contain secret material. */
export class ProviderCredentialStorageError extends Error {
  readonly code = "provider_credential_storage_error";

  constructor(
    message = "Secure provider credential storage is unavailable. Unlock the operating system credential store and try again.",
  ) {
    super(message);
    this.name = "ProviderCredentialStorageError";
  }
}

/** `…` and the last four characters, only for keys long enough that four characters reveal little. */
export function poolKeyHint(apiKey: string | undefined): string | undefined {
  const trimmed = apiKey?.trim() ?? "";
  return trimmed.length >= 16 ? `…${trimmed.slice(-4)}` : undefined;
}
