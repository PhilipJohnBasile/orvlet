/**
 * Signed release feed (specs/manual-in-app-updates.md, specs/cli-self-update.md): the feed format,
 * version comparison and which release a check offers. Pure: fetching, signature verification and
 * downloads live in `release-feed-node.ts`. Nothing here contacts a network.
 */
import { z } from "zod";
import { parseCalendarReleaseVersion } from "./release-version.js";

/** Largest feed Main or the CLI reads; a larger response is refused. */
export const RELEASE_FEED_MAX_BYTES = 256 * 1024;
/** Largest signature file (base64 of 64 bytes plus whitespace). */
export const RELEASE_FEED_SIGNATURE_MAX_BYTES = 1024;
/** Largest asset a download accepts (2 GiB). */
export const RELEASE_ASSET_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Stable release feed and its Ed25519 public key. Installed clients keep trusting this key across
 * releases. Keep the matching private key outside the source tree and build outputs.
 */
export const OFFICIAL_RELEASE_FEED = {
  url: "https://github.com/PhilipJohnBasile/orvlet/releases/latest/download/orvlet-release-feed.json",
  publicKey: "Xz6lWrCFkTKlegzXUtMPoLab+5Sel43KN/UXKLPh/YA=",
} as const;

export const RELEASE_FEED_URL_ENV = "ORVLET_UPDATE_FEED_URL";
export const RELEASE_FEED_PUBLIC_KEY_ENV = "ORVLET_UPDATE_PUBLIC_KEY";

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/u;

export type ReleaseAssetKind = "desktop-dmg" | "desktop-zip" | "cli";
export type ReleasePlatform = "darwin-arm64" | "linux-arm64" | "linux-x64";

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host);
}

/** HTTPS, or plain HTTP only to this Mac (a local test or mirror). */
export function isAllowedReleaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopbackHost(url.hostname);
}

const releaseUrlSchema = z.string().max(2048).refine(isAllowedReleaseUrl, "must be https (or http to this Mac)");

export const releaseAssetSchema = z.strictObject({
  kind: z.enum(["desktop-dmg", "desktop-zip", "cli"]),
  platform: z.enum(["darwin-arm64", "linux-arm64", "linux-x64"]),
  url: releaseUrlSchema,
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  size: z.number().int().positive().max(RELEASE_ASSET_MAX_BYTES),
});
export type ReleaseAsset = z.infer<typeof releaseAssetSchema>;

export const releaseEntrySchema = z.strictObject({
  version: z.string().refine((value) => SEMVER.test(value) || parseCalendarReleaseVersion(value) !== null,
    "Release version must be a valid calendar or historical semantic version."),
  publishedAt: z.string().max(64),
  notes: z.string().max(20_000).optional(),
  assets: z.array(releaseAssetSchema).max(20),
});
export type ReleaseEntry = z.infer<typeof releaseEntrySchema>;

export const releaseFeedSchema = z.strictObject({
  schema: z.literal(1),
  product: z.literal("orvlet"),
  releases: z.array(releaseEntrySchema).max(200),
});
export type ReleaseFeed = z.infer<typeof releaseFeedSchema>;

export const updateFeedChannelSchema = z.enum(["stable", "preview"]);
export type UpdateFeedChannel = z.infer<typeof updateFeedChannelSchema>;

export interface ReleaseFeedConfig {
  url: string;
  /** Base64 of the raw 32-byte Ed25519 public key. */
  publicKey: string;
}

export type ReleaseFeedConfigResult =
  | { ok: true; config: ReleaseFeedConfig }
  | { ok: false; problem: string };

/** Base64 of exactly 32 bytes. Pure. */
export function isValidReleasePublicKey(value: string): boolean {
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9+/]{43}=$/u.test(trimmed)) return false;
  return true;
}

/**
 * The feed a check uses: the official feed, or, only when `allowOverrides` (development runs and
 * tests, never a packaged app or a standalone CLI binary), the environment overrides (both must be
 * set). A feed without a valid public key is never used. Pure.
 */
export function resolveReleaseFeedConfig(
  env: Readonly<Record<string, string | undefined>>,
  official: ReleaseFeedConfig = OFFICIAL_RELEASE_FEED,
  allowOverrides = true,
): ReleaseFeedConfigResult {
  return resolveReleaseFeedConfigBase(env, official, allowOverrides);
}

/**
 * The feed with an administrator's mirror URL applied (specs/managed-policy.md, row 3126): the
 * mirror only changes where the signed feed and its signature are fetched. The public key stays the
 * official one, so a mirror that serves anything not signed by it is rejected like any other feed.
 * The mirror must be https; a bad one disables checks rather than falling back silently. Pure.
 */
export function applyManagedReleaseFeedMirror(
  result: ReleaseFeedConfigResult,
  mirrorUrl: string | undefined,
): ReleaseFeedConfigResult {
  const mirror = mirrorUrl?.trim();
  if (!mirror || !result.ok) return result;
  if (!/^https:\/\//iu.test(mirror) || !isAllowedReleaseUrl(mirror)) {
    return { ok: false, problem: "The release feed address set by your administrator must use https." };
  }
  return { ok: true, config: { url: mirror, publicKey: result.config.publicKey } };
}

function resolveReleaseFeedConfigBase(
  env: Readonly<Record<string, string | undefined>>,
  official: ReleaseFeedConfig,
  allowOverrides: boolean,
): ReleaseFeedConfigResult {
  const envUrl = allowOverrides ? env[RELEASE_FEED_URL_ENV]?.trim() : undefined;
  const envKey = allowOverrides ? env[RELEASE_FEED_PUBLIC_KEY_ENV]?.trim() : undefined;
  if (envUrl || envKey) {
    if (!envUrl || !envKey) {
      return {
        ok: false,
        problem: `Set both ${RELEASE_FEED_URL_ENV} and ${RELEASE_FEED_PUBLIC_KEY_ENV} to use another release feed.`,
      };
    }
    if (!isAllowedReleaseUrl(envUrl)) {
      return { ok: false, problem: "The release feed address must use https (or http to this Mac)." };
    }
    if (!isValidReleasePublicKey(envKey)) {
      return { ok: false, problem: "The release feed public key is not a base64 Ed25519 key." };
    }
    return { ok: true, config: { url: envUrl, publicKey: envKey } };
  }
  if (!isValidReleasePublicKey(official.publicKey)) {
    return {
      ok: false,
      problem: "Update checks are not available in this build because it has no release signing key.",
    };
  }
  return { ok: true, config: { url: official.url, publicKey: official.publicKey } };
}

/**
 * The release feed a test build embeds (`ORVLET_TEST_BUILD_RELEASE_FEED_URL` and `_KEY` at bundle
 * time, for packaged-app acceptance). Accepted only as plain http to this Mac with a valid key, so a
 * test seam can never point a build at a remote feed. Anything else is ignored. Pure.
 */
export function acceptTestBuildReleaseFeed(value: unknown): ReleaseFeedConfig | null {
  if (!value || typeof value !== "object") return null;
  const { url, publicKey } = value as { url?: unknown; publicKey?: unknown };
  if (typeof url !== "string" || typeof publicKey !== "string") return null;
  if (!isValidReleasePublicKey(publicKey) || !isAllowedReleaseUrl(url)) return null;
  if (new URL(url).protocol !== "http:") return null;
  return { url, publicKey: publicKey.trim() };
}

/** The signature file published next to the feed. Pure. */
export function releaseFeedSignatureUrl(feedUrl: string): string {
  const url = new URL(feedUrl);
  url.pathname = `${url.pathname}.sig`;
  return url.toString();
}

function parseReleaseVersion(value: string): { core: number[]; pre: string[] } | null {
  const normalized = value.trim().replace(/^v/u, "");
  const calendar = parseCalendarReleaseVersion(normalized);
  if (calendar) return { core: calendar.components, pre: [] };
  const match = SEMVER.exec(normalized);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

/** Calendar and historical semantic order; negative when a < b. Invalid versions sort first. */
export function compareReleaseVersions(a: string, b: string): number {
  const left = parseReleaseVersion(a);
  const right = parseReleaseVersion(b);
  if (!left || !right) return left ? 1 : right ? -1 : 0;
  for (let index = 0; index < Math.max(left.core.length, right.core.length); index += 1) {
    const diff = (left.core[index] ?? 0) - (right.core[index] ?? 0);
    if (diff !== 0) return diff;
  }
  if (left.pre.length === 0 || right.pre.length === 0) {
    return left.pre.length === right.pre.length ? 0 : left.pre.length === 0 ? 1 : -1;
  }
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const l = left.pre[index];
    const r = right.pre[index];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const ln = /^\d+$/u.test(l) ? Number(l) : null;
    const rn = /^\d+$/u.test(r) ? Number(r) : null;
    if (ln !== null && rn !== null) {
      if (ln !== rn) return ln - rn;
    } else if (ln !== null) {
      return -1;
    } else if (rn !== null) {
      return 1;
    } else if (l !== r) {
      return l < r ? -1 : 1;
    }
  }
  return 0;
}

export function isPrereleaseVersion(version: string): boolean {
  return (parseReleaseVersion(version)?.pre.length ?? 0) > 0;
}

export interface AvailableUpdate {
  release: ReleaseEntry;
  asset: ReleaseAsset;
}

/**
 * The newest release newer than `currentVersion` that has an asset of `kind` for `platform`.
 * Pre-releases are offered only to a pre-release installation. Pure.
 */
export function selectAvailableUpdate(
  feed: ReleaseFeed,
  input: { currentVersion: string; kind: ReleaseAssetKind; platform: ReleasePlatform },
): AvailableUpdate | null {
  const allowPrerelease = isPrereleaseVersion(input.currentVersion);
  let best: AvailableUpdate | null = null;
  for (const release of feed.releases) {
    if (!allowPrerelease && isPrereleaseVersion(release.version)) continue;
    if (compareReleaseVersions(release.version, input.currentVersion) <= 0) continue;
    const asset = release.assets.find((item) => item.kind === input.kind && item.platform === input.platform);
    if (!asset) continue;
    if (!best || compareReleaseVersions(release.version, best.release.version) > 0) {
      best = { release, asset };
    }
  }
  return best;
}

/** A file name for a downloaded asset: the URL's last segment, made safe. Pure. */
export function releaseAssetFileName(asset: ReleaseAsset, version: string): string {
  let base = "";
  try {
    base = decodeURIComponent(new URL(asset.url).pathname.split("/").pop() ?? "");
  } catch {
    base = "";
  }
  const safe = base.replace(/[^A-Za-z0-9._+-]/gu, "_").replace(/^\.+/u, "").slice(0, 120);
  if (safe) return safe;
  const extension = asset.kind === "desktop-dmg" ? ".dmg" : asset.kind === "desktop-zip" ? ".zip" : "";
  return `Orvlet-${version}-${asset.platform}${extension}`;
}

export const updateCheckResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("unavailable"), currentVersion: z.string(), problem: z.string() }),
  z.strictObject({ status: z.literal("up-to-date"), currentVersion: z.string(), checkedAt: z.string() }),
  z.strictObject({
    status: z.literal("available"),
    currentVersion: z.string(),
    checkedAt: z.string(),
    version: z.string(),
    publishedAt: z.string(),
    notes: z.string().optional(),
    size: z.number(),
    fileName: z.string(),
  }),
  z.strictObject({ status: z.literal("failed"), currentVersion: z.string(), problem: z.string() }),
]);
export type UpdateCheckResult = z.infer<typeof updateCheckResultSchema>;

/** The automatic check's notice: an available release from a verified feed (specs/manual-in-app-updates.md). */
export const availableUpdateNoticeSchema = z.strictObject({
  version: z.string().min(1).max(64),
  publishedAt: z.string().max(64),
  notes: z.string().max(600).optional(),
  size: z.number().int().nonnegative(),
});
export type AvailableUpdateNotice = z.infer<typeof availableUpdateNoticeSchema>;

export const updateDownloadResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), path: z.string(), version: z.string() }),
  z.strictObject({ ok: z.literal(false), problem: z.string() }),
]);
export type UpdateDownloadResult = z.infer<typeof updateDownloadResultSchema>;

/** Show in Finder / Open disk image: done only after the saved file is verified again. */
export const updateFileActionResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), problem: z.string() }),
]);
export type UpdateFileActionResult = z.infer<typeof updateFileActionResultSchema>;

/** Most redirects a feed, signature or asset request follows. */
export const RELEASE_MAX_REDIRECTS = 5;

/**
 * Whether a release request may follow a redirect from `from` to `to`: the target must itself be an
 * allowed release URL, and an https request never continues over plain http (a loopback http
 * address may move to https or to another loopback http address). Pure.
 */
export function isTrustedReleaseRedirect(from: string, to: string): boolean {
  if (!isAllowedReleaseUrl(to)) return false;
  try {
    return !(new URL(from).protocol === "https:" && new URL(to).protocol !== "https:");
  } catch {
    return false;
  }
}
