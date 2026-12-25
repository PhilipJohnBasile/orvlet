export interface BrowserLocalPreviewDirectoryRecord {
  readonly root: string;
  readonly rootUrl: string;
  readonly expiresAt: number;
}

export interface BrowserLocalPreviewOptions {
  /** Warning sink for rejected files or suspicious access attempts (never logs file contents). */
  warn?: (message: string) => void;
  /** Clock override for deterministic TTL testing. Defaults to `Date.now`. */
  now?: () => number;
  /** Directory authorization time-to-live in milliseconds. Defaults to 1 hour. */
  ttlMs?: number;
  /** Maximum concurrently authorized directories before LRU eviction. Defaults to 64. */
  maxDirectories?: number;
  /** Maximum single-resource byte size served by the preview handler. Defaults to 64 MiB. */
  maxResponseBytes?: number;
}

export interface BrowserLocalPreviewContract {
  /**
   * Trusted host entry point only: validates a local HTML `file://` URL, registers its canonical
   * containing directory with a TTL, and returns its signed `orvlet-local-preview:` URL.
   * Non-`file:` URLs are returned unchanged without granting new permissions.
   */
  resolveNavigation(url: string): Promise<string>;
  /**
   * Validates the signed origin token, active registration, secret blocklist, and handle-bound
   * file identity on every `GET`/`HEAD` request, returning a read-only response (`200`, `206`,
   * `403`, `404`, `405`, `413`, or `416`).
   */
  respond(request: Request): Promise<Response>;
  /** Only report the active document and resources served by GET under its signed root. */
  verifiedResources?(documentUrl: string, urls: string[]): string[];
  /** Explicitly revokes a previously authorized directory immediately. */
  revokeDirectory(rootDir: string): Promise<boolean>;
  /** Revokes every active directory authorization immediately. */
  revokeAll(): void;
  /** Returns non-secret metadata about currently active non-expired authorizations. */
  listAuthorizedDirectories(): ReadonlyArray<BrowserLocalPreviewDirectoryRecord>;
}
