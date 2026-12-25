export class EncryptedModelVaultError extends Error {
  constructor(readonly code: string) {
    super(messageForCode(code));
    this.name = "EncryptedModelVaultError";
  }
}

function messageForCode(code: string): string {
  switch (code) {
    case "authentication_cancelled":
      return "Authentication was cancelled. The encrypted model vault stays locked.";
    case "authentication_failed":
      return "macOS could not confirm it is you. The encrypted model vault stays locked.";
    case "authentication_unavailable":
      return "This Mac cannot ask for Touch ID or your account password right now. The encrypted model vault stays locked.";
    case "secure_enclave_unavailable":
      return "Encrypted model vaults need a Mac with a Secure Enclave.";
    case "envelope_invalid":
    case "foreign_vault":
      return "This vault's key is missing, changed or belongs to another Mac. The vault was not mounted.";
    case "not_found":
      return "This encrypted model vault is not registered.";
    case "image_missing":
      return "The encrypted model vault image is unavailable. Reconnect its volume and try again.";
    case "image_exists":
    case "image_create_failed":
      return "The encrypted model vault could not be created. No existing files were changed.";
    case "image_attach_failed":
    case "incorrect_passphrase":
      return "The encrypted model vault could not be mounted. Its image and key were preserved.";
    case "image_detach_failed":
      return "The encrypted model vault could not be ejected because files on it are still in use. It stays unlocked.";
    case "shutdown_engine_failed":
      return "The Orvlet Engine could not stop, so its encrypted model vault was left mounted to protect active access.";
    case "metadata_unavailable":
      return "Encrypted model vault metadata could not be read or saved. The vault was not changed.";
    case "unsupported_platform":
      return "Encrypted model vaults are available on macOS only.";
    case "helper_unavailable":
      return "The encrypted model vault helper is unavailable in this installation. The vault was not unlocked.";
    case "closing":
      return "Orvlet is quitting. The encrypted model vault was not changed.";
    case "image_still_attached":
      return "Lock the vault and close any files on its disk image before rotating its key.";
    case "rotation_recovery_required":
    case "passphrase_change_failed":
    case "rotation_unconfirmed":
      return "Key rotation could not be confirmed. Unlock the vault to check or recover its key, then lock it before trying again.";
    default:
      return "The encrypted model vault operation could not be completed.";
  }
}
