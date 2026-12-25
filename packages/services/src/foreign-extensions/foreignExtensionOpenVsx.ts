/**
 * Open VSX side of sandboxed VS Code extension review (row 1611 class 2,
 * specs/cross-editor-executable-translation.md, "Install"): one detail lookup, one bounded
 * package download from the allowed registry hosts and the registry's published SHA-256, which
 * must match. Nothing is written; the caller stages the bytes in memory for review.
 */
import { createHash } from "node:crypto";
import type { ForeignExtensionReview, ForeignExtensionSource } from "@orvlet/shared/foreign-extension-contract";
import { buildOpenVsxDetailUrl, isAllowedOpenVsxDownloadUrl, parseOpenVsxPackageDetail } from "@orvlet/shared/open-vsx";
import { downloadOpenVsxPackage, getOpenVsxJson } from "../open-vsx/openVsxThemes.js";

export interface FetchedOpenVsxPackage {
  bytes: Buffer;
  source: ForeignExtensionSource;
  registry: NonNullable<ForeignExtensionReview["registry"]>;
  registrySha256Verified: boolean;
}

export async function fetchReviewedOpenVsxPackage(
  fetchImpl: typeof fetch,
  request: { namespace: string; name: string },
): Promise<FetchedOpenVsxPackage> {
  let detail;
  try {
    detail = parseOpenVsxPackageDetail(await getOpenVsxJson(fetchImpl, buildOpenVsxDetailUrl(request.namespace, request.name), "package lookup"));
  } catch (error) {
    throw new Error(
      error instanceof Error && error.message.startsWith("Open VSX") ? error.message : "Open VSX package lookup returned an unexpected response",
    );
  }
  if (detail.namespace !== request.namespace || detail.name !== request.name)
    throw new Error("Open VSX returned a different package than the one requested.");
  if (!detail.downloadable || !detail.downloadUrl) throw new Error("Open VSX offers no download for this package version.");
  const bytes = await downloadOpenVsxPackage(fetchImpl, detail.downloadUrl);
  let registrySha256Verified = false;
  if (detail.sha256Url && isAllowedOpenVsxDownloadUrl(detail.sha256Url)) {
    // The registry redirects this file to its storage host, like the package itself; the same
    // bounded, allowed-hosts-only download follows it.
    const published = (await downloadOpenVsxPackage(fetchImpl, detail.sha256Url)).toString("utf8").slice(0, 1024).trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
    if (/^[0-9a-f]{64}$/u.test(published)) {
      if (published !== createHash("sha256").update(bytes).digest("hex"))
        throw new Error("The downloaded package does not match the SHA-256 Open VSX publishes for it; nothing was staged.");
      registrySha256Verified = true;
    }
  }
  return {
    bytes,
    source: { kind: "open-vsx", namespace: detail.namespace, name: detail.name },
    registry: {
      verified: detail.verified,
      deprecated: detail.deprecated,
      ...(detail.license ? { license: detail.license } : {}),
      ...(detail.repository ? { repository: detail.repository } : {}),
    },
    registrySha256Verified,
  };
}
