// Downloads an MCP Bundle from an https URL the user pasted (specs/mcp-bundles.md). This is an
// explicit user action: https only, no credentials in the URL, manual redirects, size and time limits.
import { MCP_BUNDLE_MAX_ARCHIVE_BYTES } from "./mcpBundleZip.js";

const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 180_000;

export function validateMcpBundleUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter a valid https:// URL.");
  }
  if (url.protocol !== "https:") throw new Error("Only https:// bundle URLs are supported.");
  if (url.username || url.password) throw new Error("Bundle URLs cannot contain a user name or password.");
  return url;
}

async function readLimited(response: Response): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MCP_BUNDLE_MAX_ARCHIVE_BYTES) throw new Error("The bundle is larger than 200 MiB.");
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MCP_BUNDLE_MAX_ARCHIVE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("The bundle is larger than 200 MiB.");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export async function downloadMcpBundle(fetchImpl: typeof fetch, rawUrl: string): Promise<Buffer> {
  let url = validateMcpBundleUrl(rawUrl);
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const response = await fetchImpl(url.toString(), {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { accept: "application/octet-stream, application/zip, */*" },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`The download redirected without a location (HTTP ${response.status}).`);
      url = validateMcpBundleUrl(new URL(location, url).toString());
      continue;
    }
    if (!response.ok) throw new Error(`The bundle could not be downloaded: HTTP ${response.status}.`);
    return readLimited(response);
  }
  throw new Error("The download redirected too many times.");
}
