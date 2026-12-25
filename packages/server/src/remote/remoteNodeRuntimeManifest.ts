/**
 * The Node.js runtimes remote hosts run, pinned by this app version (specs/ssh-remote-workspaces.md,
 * "Node.js runtime on demand"). They are not packaged; the desktop Local Host downloads one on
 * demand from the official distribution and accepts it only when the archive's size and SHA-256 and
 * the unpacked binary's SHA-256 match this manifest.
 *
 * The archive hashes are copied from the release's `SHASUMS256.txt`, whose signature was verified
 * against the Node.js release keys when the pin was written (`scripts/pin-remote-node-runtimes.mjs`,
 * committed copy in `third-party/runtime/node-v<version>-dist/`). Changing a pin needs a new Orvlet
 * version.
 */

export const REMOTE_NODE_RUNTIME_PLATFORMS = [
  "linux-arm64",
  "linux-x64",
  "darwin-arm64",
] as const;

export type RemoteNodeRuntimePlatform = (typeof REMOTE_NODE_RUNTIME_PLATFORMS)[number];

export interface RemoteNodeRuntimeArchivePin {
  /** File name inside `<distBaseUrl>/v<version>/`. */
  archive: string;
  archiveBytes: number;
  archiveSha256: string;
  /** SHA-256 of `node-v<version>-<platform>/bin/node` inside the archive. */
  binarySha256: string;
}

export interface RemoteNodeRuntimeManifest {
  schemaVersion: 1;
  /** Node.js version without the leading "v". */
  version: string;
  /** Official distribution base URL; the archive URL is `<distBaseUrl>/v<version>/<archive>`. */
  distBaseUrl: string;
  /** SHA-256 of the signed `SHASUMS256.txt` the archive hashes were copied from. */
  shasumsSha256: string;
  platforms: Record<RemoteNodeRuntimePlatform, RemoteNodeRuntimeArchivePin>;
}

export const REMOTE_NODE_RUNTIME_MANIFEST: RemoteNodeRuntimeManifest = {
  schemaVersion: 1,
  version: "26.12.0",
  distBaseUrl: "https://nodejs.org/dist",
  shasumsSha256: "8aacbf6731285e25677ecabd9257716429caba03952279d452ece388b47260cc",
  platforms: {
    "linux-arm64": {
      archive: "node-v26.12.0-linux-arm64.tar.xz",
      archiveBytes: 33037228,
      archiveSha256: "fd6cc729fa4448c2ac27c3fca5606019ced63c65a15c152c8df03e0cbce7f4c5",
      binarySha256: "eb9c23a331c876ff7eeb7fd08b5c215da294bc18dc3a066d526254357f0f6942",
    },
    "linux-x64": {
      archive: "node-v26.12.0-linux-x64.tar.xz",
      archiveBytes: 34060244,
      archiveSha256: "fd47865ecd6391ebb431fc815e01b9135bf83ded5cf373247e9331e196b7aded",
      binarySha256: "caa24debe02770c92a70677e2a62ca98890150e7ac1c17bcfe31bcc98cc89943",
    },
    "darwin-arm64": {
      archive: "node-v26.12.0-darwin-arm64.tar.xz",
      archiveBytes: 30630764,
      archiveSha256: "a2e255e35347f727f29aa158c552a60140b17b6ba68719d5d6fc46c7d058aa75",
      binarySha256: "12ccc7c7d8b9b33ac0740fc7c2590d2aba14ccfa0a40f3d3f7a6c4c60c87f07c",
    },
  },
};

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;
/** Upper bound for one archive; the pinned size must also match exactly. */
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

function fail(message: string): never {
  throw new Error(`[remote-node-runtime] invalid manifest: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a runtime manifest; throws on anything unexpected (no field is defaulted). */
export function parseRemoteNodeRuntimeManifest(value: unknown): RemoteNodeRuntimeManifest {
  if (!isRecord(value)) fail("expected an object");
  if (value.schemaVersion !== 1) fail(`unsupported schemaVersion ${String(value.schemaVersion)}`);
  const version = value.version;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) fail("version must look like 26.12.0");
  const distBaseUrl = value.distBaseUrl;
  if (typeof distBaseUrl !== "string" || !isAllowedRemoteNodeDistBaseUrl(distBaseUrl)) {
    fail("distBaseUrl must be https (or http to this computer)");
  }
  const shasumsSha256 = value.shasumsSha256;
  if (typeof shasumsSha256 !== "string" || !SHA256_PATTERN.test(shasumsSha256)) fail("shasumsSha256 is not a SHA-256");
  if (!isRecord(value.platforms)) fail("platforms must be an object");
  const platforms = {} as Record<RemoteNodeRuntimePlatform, RemoteNodeRuntimeArchivePin>;
  for (const key of Object.keys(value.platforms)) {
    if (!(REMOTE_NODE_RUNTIME_PLATFORMS as readonly string[]).includes(key)) fail(`unknown platform ${key}`);
  }
  for (const platform of REMOTE_NODE_RUNTIME_PLATFORMS) {
    const pin = value.platforms[platform];
    if (!isRecord(pin)) fail(`platform ${platform} is missing`);
    const expectedArchive = `node-v${version}-${platform}.tar.xz`;
    if (pin.archive !== expectedArchive) fail(`${platform}.archive must be ${expectedArchive}`);
    const archiveBytes = pin.archiveBytes;
    if (typeof archiveBytes !== "number" || !Number.isInteger(archiveBytes) || archiveBytes <= 0 || archiveBytes > MAX_ARCHIVE_BYTES) {
      fail(`${platform}.archiveBytes must be a positive integer up to ${MAX_ARCHIVE_BYTES}`);
    }
    for (const field of ["archiveSha256", "binarySha256"] as const) {
      const hash = pin[field];
      if (typeof hash !== "string" || !SHA256_PATTERN.test(hash)) fail(`${platform}.${field} is not a lowercase SHA-256`);
    }
    platforms[platform] = {
      archive: expectedArchive,
      archiveBytes,
      archiveSha256: pin.archiveSha256 as string,
      binarySha256: pin.binarySha256 as string,
    };
  }
  return { schemaVersion: 1, version, distBaseUrl: distBaseUrl.replace(/\/+$/u, ""), shasumsSha256, platforms };
}

export function isRemoteNodeRuntimePlatform(value: string): value is RemoteNodeRuntimePlatform {
  return (REMOTE_NODE_RUNTIME_PLATFORMS as readonly string[]).includes(value);
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(?:\.\d{1,3}){3}$/u.test(host);
}

/** https anywhere, or plain http to this computer only (a local mirror or test). No credentials. */
export function isAllowedRemoteNodeDistBaseUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopbackHostname(url.hostname);
}

export function buildRemoteNodeRuntimeArchiveUrl(
  manifest: RemoteNodeRuntimeManifest,
  platform: RemoteNodeRuntimePlatform,
  distBaseUrl: string = manifest.distBaseUrl,
): string {
  const base = distBaseUrl.replace(/\/+$/u, "");
  return `${base}/v${manifest.version}/${manifest.platforms[platform].archive}`;
}

/** The remote `node-runtime` marker version for a manifest (compared with the remote host's marker). */
export function remoteNodeRuntimeComponentVersion(manifest: RemoteNodeRuntimeManifest): string {
  return `v${manifest.version}`;
}
