/** Official distribution metadata adapter. Never executes the installer script. */
import { z } from "zod";
import type { ManagedEngineReleaseChannel, ManagedEngineReleaseCheck } from "@orvlet/shared/managed-engine-installs";

export const LLMSTER_INSTALLER_URL = "https://lmstudio.ai/install.sh";
const versionSchema = z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-\d+)?$/u);
const checksumSchema = z.string().regex(/^[a-f0-9]{128}$/u);
const platforms = ["darwin-arm64"] as const;
type Platform = typeof platforms[number];

/** Literal data extraction, not shell interpretation. Changed upstream grammar requires review. */
export function inspectLlmsterInstaller(text: string, platform: Platform) {
  if (Buffer.byteLength(text) > 64 * 1024 || text.includes("\r")) throw new Error("Unexpected installer size or encoding.");
  function assignment(name: string): string {
    const lines = text.split("\n").filter(line => line.startsWith(`${name}=`));
    if (lines.length !== 1) throw new Error("Missing or ambiguous installer identity.");
    const match = new RegExp(`^${name}="([A-Za-z0-9./-]+)"$`, "u").exec(lines[0]!);
    if (!match) throw new Error("Installer identity must be literal data.");
    return match[1]!;
  }
  const expected = { APP_NAME: "llmster", APP_VARIANT: "full", ZIP_EXT: ".tar.gz", CHECKSUM_EXT: ".sha512", ARTIFACT_DOWNLOAD_URL: "llmster.lmstudio.ai/download" };
  for (const [name, value] of Object.entries(expected)) if (assignment(name) !== value) throw new Error("Official bootstrap distribution identity changed.");
  const version = versionSchema.parse(assignment("APP_VERSION"));
  if (!platforms.includes(platform)) throw new Error("Unsupported platform: Apple Silicon macOS (darwin-arm64) only.");
  const base = `https://llmster.lmstudio.ai/download/${version}-${platform}.full`;
  return { version, artifactUrl: `${base}.tar.gz`, checksumUrl: `${base}.sha512` };
}

async function officialText(url: string, limit: number, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string> {
  const response = await fetchImpl(url, { redirect: "error", credentials: "omit", headers: { Accept: "text/plain" }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Official bootstrap metadata failed (HTTP ${response.status}).`);
  if (Number(response.headers.get("content-length")) > limit) throw new Error("Official bootstrap metadata exceeds its bound.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Official bootstrap metadata has no body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) throw new Error("Official bootstrap metadata exceeds its bound.");
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

export async function inspectOfficialLlmsterDistribution(fetchImpl: typeof fetch, channel: ManagedEngineReleaseChannel, signal?: AbortSignal): Promise<ManagedEngineReleaseCheck> {
  const checkedAt = new Date().toISOString();
  if (channel !== "stable") return { state: "unknown", checkedAt, message: "No reviewed llmster bootstrap feed for this channel. Stable bootstrap, app, daemon, lms and Bionic versions are separate streams." };
  try {
    // Apple Silicon artifact observation is explicit and independent of the machine doing the check.
    const distribution = inspectLlmsterInstaller(await officialText(LLMSTER_INSTALLER_URL, 64 * 1024, fetchImpl, signal), "darwin-arm64");
    const checksum = checksumSchema.parse((await officialText(distribution.checksumUrl, 256, fetchImpl, signal)).trim());
    const revision = { tag: distribution.version, commit: `sha512-${checksum}`, artifact: { url: distribution.artifactUrl, sha512: checksum } };
    return { state: "checked", checkedAt, latest: { tag: distribution.version, url: distribution.artifactUrl }, resolvedRevision: revision, publishedChannels: ["stable"], message: "Official full distribution resolved with SHA512. Daemon version is checked separately after private bootstrap. Includes bundled Nomic weights; original package and private data are retained." };
  } catch {
    return { state: "error", checkedAt, message: "Official llmster bootstrap metadata could not be validated or reached. No artifact or installer was executed; retry explicitly after reviewing the source." };
  }
}
