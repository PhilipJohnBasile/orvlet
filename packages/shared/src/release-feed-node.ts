/**
 * Node side of the signed release feed (specs/manual-in-app-updates.md, specs/cli-self-update.md):
 * fetch the feed and its detached Ed25519 signature, verify both before parsing, and download one
 * asset while hashing it, keeping it only when size and SHA-256 match. Callers run this only on an
 * explicit user action; nothing here is scheduled or retried.
 */
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rm } from "node:fs/promises";
import { extname, join } from "node:path";
import {
  RELEASE_FEED_MAX_BYTES,
  RELEASE_FEED_SIGNATURE_MAX_BYTES,
  RELEASE_MAX_REDIRECTS,
  isTrustedReleaseRedirect,
  releaseFeedSchema,
  releaseFeedSignatureUrl,
  selectAvailableUpdate,
  type AvailableUpdate,
  type ReleaseAsset,
  type ReleaseAssetKind,
  type ReleaseFeed,
  type ReleaseFeedConfig,
  type ReleasePlatform,
} from "./release-feed.js";

export type FetchLike = (url: string, init?: { signal?: AbortSignal; redirect?: "follow" | "manual" }) => Promise<Response>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function originOf(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "an invalid address";
  }
}

/**
 * One GET of a feed, signature or asset URL. Redirects are followed by hand, at most
 * RELEASE_MAX_REDIRECTS, and only to a trusted address (`isTrustedReleaseRedirect`: https, never
 * from https down to http, plain http only on this Mac); anything else is refused before a byte of
 * the target is read. Throws with a plain-English reason.
 */
export async function fetchReleaseUrl(fetchImpl: FetchLike, url: string, signal?: AbortSignal): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    const response = await fetchImpl(current, { ...(signal ? { signal } : {}), redirect: "manual" });
    if (response.type === "opaqueredirect") {
      throw new Error("the server redirected and the address could not be checked");
    }
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get("location");
    if (!location) throw new Error(`the server answered HTTP ${response.status} without an address`);
    if (hop >= RELEASE_MAX_REDIRECTS) throw new Error("the server redirected too many times");
    let next: string;
    try {
      next = new URL(location, current).toString();
    } catch {
      throw new Error("the server redirected to an invalid address");
    }
    if (!isTrustedReleaseRedirect(current, next)) {
      throw new Error(`the server redirected to an address that is not trusted (${originOf(next)})`);
    }
    current = next;
  }
}

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** True when `signatureBase64` is a valid Ed25519 signature of `data` by `publicKeyBase64`. */
export function verifyReleaseFeedSignature(
  data: Uint8Array,
  signatureBase64: string,
  publicKeyBase64: string,
): boolean {
  try {
    const raw = Buffer.from(publicKeyBase64.trim(), "base64");
    const signature = Buffer.from(signatureBase64.trim(), "base64");
    if (raw.length !== 32 || signature.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
    return verify(null, data, key, signature);
  } catch {
    return false;
  }
}

async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > limit) throw new Error("response is too large");
  if (!response.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Error("response is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export type VerifiedFeedResult =
  | { ok: true; feed: ReleaseFeed }
  | { ok: false; problem: string };

/** Fetches `<url>` and `<url>.sig`, verifies the signature over the exact bytes, then parses. */
export async function fetchVerifiedReleaseFeed(input: {
  config: ReleaseFeedConfig;
  fetch: FetchLike;
  signal?: AbortSignal;
}): Promise<VerifiedFeedResult> {
  let feedBytes: Uint8Array;
  let signatureText: string;
  try {
    const [feedResponse, signatureResponse] = await Promise.all([
      fetchReleaseUrl(input.fetch, input.config.url, input.signal),
      fetchReleaseUrl(input.fetch, releaseFeedSignatureUrl(input.config.url), input.signal),
    ]);
    if (!feedResponse.ok) return { ok: false, problem: `The release feed answered HTTP ${feedResponse.status}.` };
    if (!signatureResponse.ok) {
      return { ok: false, problem: `The release feed signature answered HTTP ${signatureResponse.status}.` };
    }
    feedBytes = await readLimited(feedResponse, RELEASE_FEED_MAX_BYTES);
    signatureText = Buffer.from(await readLimited(signatureResponse, RELEASE_FEED_SIGNATURE_MAX_BYTES)).toString("utf8");
  } catch (error) {
    return { ok: false, problem: `The release feed could not be read: ${describeError(error)}` };
  }
  if (!verifyReleaseFeedSignature(feedBytes, signatureText, input.config.publicKey)) {
    return { ok: false, problem: "The release feed signature is not valid. Nothing was trusted." };
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(feedBytes).toString("utf8"));
  } catch {
    return { ok: false, problem: "The signed release feed is not valid JSON." };
  }
  const parsed = releaseFeedSchema.safeParse(json);
  if (!parsed.success) return { ok: false, problem: "The signed release feed has an unknown format." };
  return { ok: true, feed: parsed.data };
}

export type UpdateLookupResult =
  | { ok: true; update: AvailableUpdate | null }
  | { ok: false; problem: string };

export async function lookUpVerifiedUpdate(input: {
  config: ReleaseFeedConfig;
  fetch: FetchLike;
  currentVersion: string;
  kind: ReleaseAssetKind;
  platform: ReleasePlatform;
  signal?: AbortSignal;
}): Promise<UpdateLookupResult> {
  const feed = await fetchVerifiedReleaseFeed(input);
  if (!feed.ok) return feed;
  return {
    ok: true,
    update: selectAvailableUpdate(feed.feed, {
      currentVersion: input.currentVersion,
      kind: input.kind,
      platform: input.platform,
    }),
  };
}

export type VerifiedDownloadResult = { ok: true; path: string } | { ok: false; problem: string };

async function sha256OfFile(path: string): Promise<{ digest: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      size += (chunk as Buffer).byteLength;
      hash.update(chunk as Buffer);
    }
  } finally {
    await file.close();
  }
  return { digest: hash.digest("hex"), size };
}

/**
 * True when `path` is still a regular file (not a link) whose size and SHA-256 match the signed
 * feed. Used before a saved download is reused, shown or opened, so a file changed after the
 * download is never handed over.
 */
export async function verifySavedReleaseAsset(path: string, asset: ReleaseAsset): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size !== asset.size) return false;
    const onDisk = await sha256OfFile(path);
    return onDisk.size === asset.size && onDisk.digest === asset.sha256;
  } catch {
    return false;
  }
}

/**
 * Copies the saved download into `directory` (emptied first, mode 0700) while hashing the bytes read
 * through one descriptor of the source (opened with O_NOFOLLOW, checked to be a regular file of the
 * signed size). The copy is written with O_EXCL and mode 0600 and kept only when those same bytes
 * match the signed SHA-256, so what is opened afterwards is exactly what was verified: a change to
 * the user's file after this point cannot reach it.
 */
export async function copyVerifiedReleaseAsset(input: {
  source: string;
  asset: ReleaseAsset;
  directory: string;
  fileName: string;
}): Promise<VerifiedDownloadResult> {
  const { asset } = input;
  await rm(input.directory, { recursive: true, force: true });
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  const target = join(input.directory, input.fileName);
  let source;
  try {
    source = await open(input.source, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return { ok: false, problem: "the saved file could not be read" };
  }
  try {
    const info = await source.stat();
    if (!info.isFile() || info.size !== asset.size) return { ok: false, problem: "the saved file does not match the signed feed" };
    const hash = createHash("sha256");
    let size = 0;
    const copy = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        const bytes = chunk as Buffer;
        size += bytes.byteLength;
        if (size > asset.size) break;
        hash.update(bytes);
        await copy.write(bytes);
      }
    } finally {
      await copy.close();
    }
    if (size !== asset.size || hash.digest("hex") !== asset.sha256) {
      await rm(target, { force: true });
      return { ok: false, problem: "the saved file does not match the signed feed" };
    }
    return { ok: true, path: target };
  } catch (error) {
    await rm(target, { force: true }).catch(() => undefined);
    return { ok: false, problem: describeError(error) };
  } finally {
    await source.close();
  }
}

/**
 * Hard-links `from` to `<directory>/<fileName>`, or to "<name> (2).ext", "<name> (3).ext"… when a
 * file with that name exists: an existing file is never replaced. Returns the new path.
 */
async function linkUnique(from: string, directory: string, fileName: string): Promise<string> {
  const extension = extname(fileName);
  const stem = fileName.slice(0, fileName.length - extension.length);
  for (let index = 1; index < 1000; index += 1) {
    const candidate = join(directory, index === 1 ? fileName : `${stem} (${index})${extension}`);
    try {
      await link(from, candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("no free file name");
}

/**
 * Streams `asset.url` into a new, uniquely named `.part` file (created with O_EXCL and O_NOFOLLOW,
 * mode 0600), hashing as it goes. When size and SHA-256 match the signed feed, the file is linked to
 * `<fileName>` (or a numbered name when that exists; nothing is overwritten), hashed again from disk,
 * and only then handed over. Any mismatch deletes what was written.
 */
export async function downloadVerifiedReleaseAsset(input: {
  asset: ReleaseAsset;
  directory: string;
  fileName: string;
  fetch: FetchLike;
  signal?: AbortSignal;
  onProgress?: (received: number, total: number) => void;
}): Promise<VerifiedDownloadResult> {
  const { asset } = input;
  await mkdir(input.directory, { recursive: true });
  const partPath = join(input.directory, `.${input.fileName}.${randomUUID()}.part`);
  const hash = createHash("sha256");
  let received = 0;
  let finalPath: string | null = null;
  try {
    const response = await fetchReleaseUrl(input.fetch, asset.url, input.signal);
    if (!response.ok || !response.body) {
      return { ok: false, problem: `The download answered HTTP ${response.status}.` };
    }
    const file = await open(partPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > asset.size) {
          await reader.cancel().catch(() => undefined);
          throw new Error("the download is larger than the signed feed says");
        }
        hash.update(value);
        await file.write(value);
        input.onProgress?.(received, asset.size);
      }
    } finally {
      await file.close();
    }
    if (received !== asset.size) throw new Error("the download size does not match the signed feed");
    if (hash.digest("hex") !== asset.sha256) throw new Error("the download checksum does not match the signed feed");
    finalPath = await linkUnique(partPath, input.directory, input.fileName);
    await rm(partPath, { force: true });
    const info = await lstat(finalPath);
    const onDisk = await sha256OfFile(finalPath);
    if (!info.isFile() || onDisk.size !== asset.size || onDisk.digest !== asset.sha256) {
      throw new Error("the saved file does not match the signed feed");
    }
    return { ok: true, path: finalPath };
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => undefined);
    if (finalPath) await rm(finalPath, { force: true }).catch(() => undefined);
    return { ok: false, problem: `The update was not saved: ${describeError(error)}.` };
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/\.$/u, "");
  return String(error);
}
