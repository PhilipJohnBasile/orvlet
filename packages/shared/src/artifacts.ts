/**
 * Artifact sandbox contract shared by Main, the Host version store and the renderer (specs/artifacts.md,
 * specs/mcp-apps.md). Pure: no Node or DOM APIs, so every process can import it.
 */

export const ARTIFACT_SCHEME = "orvlet-artifact";
export const ARTIFACT_PARTITION = "persist:orvlet-artifacts";
export const MCP_APP_HOST_PREFIX = "mcp-";
/** Live artifact origins (specs/live-artifacts.md): one `live-<hash>` host per artifact. */
export const LIVE_ARTIFACT_HOST_PREFIX = "live-";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui";
export const MCP_APPS_SUPPORTED_PROTOCOL_VERSIONS = ["2026-01-26", "2025-06-18"] as const;
export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26";

/** Negotiates the MCP Apps `ui/initialize` protocol version (2.x `2026-01-26` or legacy `2025-06-18`). */
export function negotiateMcpAppProtocolVersion(requested: unknown): string {
  return typeof requested === "string" &&
    (MCP_APPS_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : MCP_APPS_PROTOCOL_VERSION;
}
/** ipc-message channel between the MCP App guest preload and the embedding renderer. */
export const MCP_APP_BRIDGE_CHANNEL = "orvlet:mcp-app-bridge";
export const MCP_APP_BRIDGE_MAX_MESSAGE_BYTES = 256 * 1024;

export const ARTIFACT_LIMITS = {
  entryMaxBytes: 5 * 1024 * 1024,
  maxAssets: 32,
  versionMaxBytes: 20 * 1024 * 1024,
  maxVersionsPerArtifact: 200,
  thumbnailMaxBytes: 512 * 1024,
  mcpAppHtmlMaxBytes: 2 * 1024 * 1024,
  pathMaxLength: 512,
  pathMaxSegments: 16,
  maxApprovedCdnUrls: 16,
} as const;

export type ArtifactKind = "html" | "svg" | "markdown" | "mermaid" | "image";

const EXTENSION_KINDS: Record<string, ArtifactKind> = {
  html: "html",
  htm: "html",
  svg: "svg",
  md: "markdown",
  markdown: "markdown",
  mmd: "mermaid",
  mermaid: "mermaid",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  bmp: "image",
};

const MEDIA_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  svg: "image/svg+xml",
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  mmd: "text/plain; charset=utf-8",
  mermaid: "text/plain; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
};

function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function getArtifactKindForPath(path: string): ArtifactKind | null {
  return EXTENSION_KINDS[extensionOf(path)] ?? null;
}

export function getArtifactMediaType(path: string): string {
  return MEDIA_TYPES[extensionOf(path)] ?? "application/octet-stream";
}

/**
 * A relative path inside one artifact version. Rejects empty, `.`/`..` segments, absolute paths,
 * backslashes, drive letters, control characters, percent-encoding and query/fragment markers.
 */
export function isSafeArtifactRelativePath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.length > ARTIFACT_LIMITS.pathMaxLength) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes(":")) return false;
  for (const character of path) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || character === "%" || character === "?" || character === "#") {
      return false;
    }
  }
  const segments = path.split("/");
  if (segments.length > ARTIFACT_LIMITS.pathMaxSegments) return false;
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
export const ARTIFACT_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface ArtifactManifestFile {
  path: string;
  sha256: string;
  size: number;
}

/** Canonical JSON whose SHA-256 is the version hash. Both the Host store and Main compute it. */
export function canonicalArtifactManifestJson(input: {
  entry: string;
  files: readonly ArtifactManifestFile[];
}): string {
  const files = [...input.files]
    .map((file) => ({ path: file.path, sha256: file.sha256, size: file.size }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return JSON.stringify({ v: 1, entry: input.entry, files });
}

/** Task scope → origin host label. Valid labels pass through; others hash on the Node side. */
export function isPlainArtifactHostLabel(value: string): boolean {
  return (
    ARTIFACT_HOST_PATTERN.test(value) &&
    !value.startsWith(MCP_APP_HOST_PREFIX) &&
    !value.startsWith(LIVE_ARTIFACT_HOST_PREFIX)
  );
}

/** `https` URLs of CDN files an artifact references with Subresource Integrity. */
export interface ArtifactCdnCandidate {
  url: string;
  host: string;
  integrity: string;
  kind: "script" | "stylesheet";
}

export function isAllowedCdnCandidateUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.hash === "" &&
      url.hostname.includes(".")
    );
  } catch {
    return false;
  }
}

export const ArtifactPlatformChannels = {
  MountTicket: "artifacts:mount-ticket",
  Mount: "orvlet:artifact-mount",
  MountMcpApp: "orvlet:artifact-mount-mcp-app",
  PrintPdf: "orvlet:artifact-print-pdf",
  CaptureThumbnail: "orvlet:artifact-capture-thumbnail",
  OpenExternal: "orvlet:artifact-open-external",
  ChooseSavePath: "orvlet:artifact-choose-save-path",
} as const;

export interface ArtifactMountFile {
  path: string;
  data: Uint8Array;
}

export interface ArtifactMountRequest {
  /** Task key (host store `taskKey`); Main derives the origin host from it. */
  scopeKey: string;
  versionHash: string;
  entry: string;
  files: ArtifactMountFile[];
  /** Exact CDN URLs the user approved for this artifact (off by default). */
  approvedCdnUrls?: string[];
  /** Derived print views (Markdown/Mermaid) run no scripts. */
  scriptless?: boolean;
  /**
   * A version that declares live capabilities (specs/live-artifacts.md): served from its own
   * `live-` origin with Main's live bridge preload.
   */
  live?: { artifactId: string };
  /**
   * The version is encrypted at rest (specs/encrypted-storage.md, "Artifact and review encryption"):
   * Main keeps this copy in memory only and removes an earlier disk copy of the same version.
   */
  memoryOnly?: boolean;
  /**
   * The version comes from a remote workspace's own Host. Its disk copy is not covered by this
   * machine's encryption, so a memory-only mount of a local version leaves it in place.
   */
  remoteWorkspace?: boolean;
}

export interface ArtifactMcpAppMountRequest {
  workspaceKey: string;
  serverName: string;
  resourceUri: string;
  html: string;
}

export interface ArtifactMountResult {
  url: string;
  host: string;
}

export type ArtifactPrintPdfResult =
  | { status: "saved"; path: string }
  | { status: "cancelled" }
  | { status: "failed"; error: string };

/** A destination chosen in the native save dialog; nothing is written by choosing it. */
export type ArtifactChooseSavePathResult = { status: "chosen"; path: string } | { status: "cancelled" };

export type ArtifactFileTicketMountResult =
  | { status: "mounted"; mount: ArtifactMountResult }
  | { status: "buffer-required"; reason: "policy" | "source-layout" | "link-unavailable" };

export interface IArtifactPlatform {
  mountTicket?(request: { ticket: string }): Promise<ArtifactFileTicketMountResult>;
  mount(request: ArtifactMountRequest): Promise<ArtifactMountResult>;
  mountMcpApp(request: ArtifactMcpAppMountRequest): Promise<ArtifactMountResult>;
  printToPdf(request: { url: string; suggestedName: string }): Promise<ArtifactPrintPdfResult>;
  captureThumbnail(request: { url: string }): Promise<{ pngBase64: string | null }>;
  openExternal(request: { url: string }): Promise<{ opened: boolean; error?: string }>;
  /** Native save dialog for a `.mp4` destination (specs/editable-motion.md); cancelling returns `cancelled`. */
  chooseSavePath?(request: { suggestedName: string; extension: "mp4" }): Promise<ArtifactChooseSavePathResult>;
}

/** Parsed `orvlet-artifact://<host>/<versionHash>/<path>`; null for anything else. */
export function parseArtifactUrl(
  value: string,
): { host: string; versionHash: string; path: string } | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== `${ARTIFACT_SCHEME}:`) return null;
  if (url.username || url.password || url.port || url.search) return null;
  if (!ARTIFACT_HOST_PATTERN.test(url.hostname)) return null;
  const rawPath = url.pathname;
  if (!rawPath.startsWith("/") || rawPath.includes("//")) return null;
  // Encoded separators or dots never reach the file system.
  if (/%(?:2f|5c|2e|00)/i.test(rawPath)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath.slice(1));
  } catch {
    return null;
  }
  const slash = decoded.indexOf("/");
  if (slash <= 0) return null;
  const versionHash = decoded.slice(0, slash);
  const path = decoded.slice(slash + 1);
  if (!SHA256_HEX_PATTERN.test(versionHash) || !isSafeArtifactRelativePath(path)) return null;
  return { host: url.hostname, versionHash, path };
}
