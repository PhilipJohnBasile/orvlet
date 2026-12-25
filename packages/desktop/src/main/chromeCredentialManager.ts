import { execFile } from "node:child_process";

const SYSTEM_CREDENTIAL_TIMEOUT_MS = 15_000;
// macOS `security` outputs OSStatus compressed to 8 bits as follows:
// errSecInteractionNotAllowed(-25308) -> 36, errSecAuthFailed(-25293) -> 51,
// errSecUserCanceled(-128) -> 128. The platform reports that the user did not complete authorization.
const MAC_KEYCHAIN_ACCESS_DENIED_EXIT_CODES = new Set([36, 51, 128]);

export type MacChromeSafeStorageSecretReader = () => Promise<string>;

export class ChromeCookieAccessDeniedError extends Error {
  readonly code = "chrome_cookie_access_denied";

  constructor() {
    super("chrome_cookie_access_denied");
    this.name = "ChromeCookieAccessDeniedError";
  }
}

function execFileText(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        // The system authorization window may be locked or unresponsive; it must not block the import process indefinitely.
        timeout: SYSTEM_CREDENTIAL_TIMEOUT_MS,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

function isMacKeychainAccessDenied(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = error.code;
  return typeof code === "number" && MAC_KEYCHAIN_ACCESS_DENIED_EXIT_CODES.has(code);
}

export async function readMacChromeSafeStorageSecret(
  secretReader: MacChromeSafeStorageSecretReader = () =>
    execFileText("security", ["find-generic-password", "-w", "-s", "Chrome Safe Storage"]),
): Promise<string> {
  try {
    // The secret is consumed only in main-process memory and must never reach logs or IPC.
    return await secretReader();
  } catch (error) {
    // A user refusal or cancellation of keychain authorization signals the end of the whole import and must not be treated as a normal per-item result.
    // Fail when Cookie is unchecked; otherwise the caller would continue writing LocalStorage, contradicting the user's explicit choice.
    if (isMacKeychainAccessDenied(error)) throw new ChromeCookieAccessDeniedError();
    throw error;
  }
}
