/** Private Host port. Main provides OS encryption; the Host owns all credential files. */
export interface CredentialEncryptionPort {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

export const OS_CREDENTIAL_STORAGE_UNAVAILABLE =
  "OS credential storage is unavailable. Unlock your system keychain or configure an OS secret store, then try again.";
