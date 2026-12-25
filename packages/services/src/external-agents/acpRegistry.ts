// ACP Registry browse and install (specs/external-agents.md, "ACP Registry"). Asynchronous I/O
// only. Nothing here runs on a timer: the registry is fetched when the caller asks, and an agent is
// downloaded only by `installRegistryAgent`, which the service gates behind a confirmation.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";

export const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
export const ACP_REGISTRY_MAX_BYTES = 5 * 1024 * 1024;
export const ACP_REGISTRY_TIMEOUT_MS = 20_000;
export const ACP_DOWNLOAD_MAX_BYTES = 600 * 1024 * 1024;

const binaryTargetSchema = z
  .object({
    archive: z.string().url(),
    cmd: z.string().min(1).max(500),
    args: z.array(z.string().max(2000)).max(32).optional(),
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/u).optional(),
  })
  .passthrough();

const registryAgentSchema = z
  .object({
    id: z.string().min(1).max(100),
    name: z.string().min(1).max(200),
    version: z.string().max(100).optional(),
    description: z.string().max(2000).optional(),
    license: z.string().max(200).optional(),
    repository: z.string().max(2000).optional(),
    distribution: z
      .object({
        binary: z.record(z.string(), binaryTargetSchema).optional(),
        npx: z
          .object({ package: z.string().min(1).max(300), args: z.array(z.string().max(2000)).max(32).optional() })
          .passthrough()
          .optional(),
        uvx: z.unknown().optional(),
      })
      .passthrough()
      .default({}),
  })
  .passthrough();

export type AcpRegistryAgent = z.infer<typeof registryAgentSchema>;

export interface AcpRegistry {
  version: string;
  source: string;
  agents: AcpRegistryAgent[];
  /** Entries that were skipped, with the reason. */
  skipped: Array<{ index: number; message: string }>;
}

/** Parses a registry document; a broken entry is skipped, a broken document throws. */
export function parseAcpRegistry(raw: unknown, source: string = ACP_REGISTRY_URL): AcpRegistry {
  const document = z.object({ version: z.string().max(100).default("0"), agents: z.array(z.unknown()).max(2000) }).passthrough().parse(raw);
  const agents: AcpRegistryAgent[] = [];
  const skipped: AcpRegistry["skipped"] = [];
  const seen = new Set<string>();
  document.agents.forEach((candidate, index) => {
    const parsed = registryAgentSchema.safeParse(candidate);
    if (!parsed.success) {
      skipped.push({ index, message: parsed.error.issues[0]?.message ?? "Invalid entry." });
      return;
    }
    if (seen.has(parsed.data.id)) {
      skipped.push({ index, message: `Duplicate id ${parsed.data.id}.` });
      return;
    }
    seen.add(parsed.data.id);
    agents.push(parsed.data);
  });
  return { version: document.version, source, agents, skipped };
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

async function boundedBytes(response: Awaited<ReturnType<FetchLike>>, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new Error(`The download is larger than ${Math.floor(maxBytes / 1024 / 1024)} MiB.`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > maxBytes) throw new Error(`The download is larger than ${Math.floor(maxBytes / 1024 / 1024)} MiB.`);
  return buffer;
}

function requireHttps(url: string, what: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${what} is not a valid URL.`);
  }
  // Loopback http is allowed so tests and local mirrors work; everything else must be https.
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error(`${what} must use https.`);
  }
}

/** One explicit registry request. The caller decides when; there is no cache and no retry. */
export async function fetchAcpRegistry(options: { fetch?: FetchLike; url?: string } = {}): Promise<AcpRegistry> {
  const url = options.url ?? ACP_REGISTRY_URL;
  requireHttps(url, "The registry address");
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ACP_REGISTRY_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`The registry answered HTTP ${response.status}.`);
    const bytes = await boundedBytes(response, ACP_REGISTRY_MAX_BYTES);
    return parseAcpRegistry(JSON.parse(bytes.toString("utf8")), url);
  } catch (error) {
    if (controller.signal.aborted) throw new Error("The registry did not answer in time.");
    throw new Error(`The registry could not be read: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** The registry's platform key for this machine, for example `darwin-aarch64`. */
export function registryPlatformKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const os = platform === "darwin" ? "darwin" : platform === "win32" ? "windows" : "linux";
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
  return `${os}-${cpu}`;
}

export interface RegistryInstallPlan {
  kind: "binary" | "npm";
  version: string;
  /** What the confirmation shows. */
  description: string;
}

function pinnedNpmVersion(spec: string): string | undefined {
  const at = spec.lastIndexOf("@");
  if (at <= 0) return undefined;
  const version = spec.slice(at + 1);
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version) ? version : undefined;
}

/** How this machine can install an agent, or the reason it cannot. */
export function planRegistryInstall(
  agent: AcpRegistryAgent,
  platformKey: string = registryPlatformKey(),
): { ok: true; plan: RegistryInstallPlan } | { ok: false; reason: string } {
  const target = agent.distribution.binary?.[platformKey];
  if (target) {
    if (!agent.version) return { ok: false, reason: "The registry gives no pinned version for this agent." };
    return { ok: true, plan: { kind: "binary", version: agent.version, description: `Downloads ${target.archive}` } };
  }
  const npx = agent.distribution.npx;
  if (npx) {
    const version = pinnedNpmVersion(npx.package);
    if (!version) return { ok: false, reason: `The package ${npx.package} has no pinned version.` };
    return { ok: true, plan: { kind: "npm", version, description: `Installs the npm package ${npx.package}` } };
  }
  return { ok: false, reason: `The registry lists no download for ${platformKey}.` };
}

export function managedAgentsRoot(configDir: string): string {
  return join(configDir, "agents");
}

function insideDirectory(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

async function run(command: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
    let output = "";
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-4000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code, output });
    });
  });
}

/** Lists archive members and rejects any that would land outside the target folder. */
async function assertSafeArchive(archive: string, targetDir: string): Promise<void> {
  const isZip = archive.endsWith(".zip");
  const listing = isZip ? await run("unzip", ["-Z1", archive], targetDir, 60_000) : await run("tar", ["-tf", archive], targetDir, 60_000);
  if (listing.code !== 0) throw new Error(`The archive could not be read: ${listing.output.trim() || "unknown error"}`);
  for (const name of listing.output.split("\n").map((line) => line.trim()).filter(Boolean)) {
    if (name.startsWith("/") || name.split(/[\\/]/u).includes("..") || /^[A-Za-z]:/u.test(name)) {
      throw new Error(`The archive contains an unsafe path (${name}); nothing was extracted.`);
    }
  }
}

export interface InstalledRegistryAgent {
  command: string;
  args: string[];
  version: string;
  managedDir: string;
}

export interface InstallOptions {
  agent: AcpRegistryAgent;
  /** `~/.orvlet/cli`; the agent goes into `<configDir>/agents/<id>`. */
  configDir: string;
  fetch?: FetchLike;
  platformKey?: string;
  /** Overrides `npm` (tests). */
  npmCommand?: string;
}

/** Downloads and installs one registry agent into the managed folder. Throws with a user-facing message. */
export async function installRegistryAgent(options: InstallOptions): Promise<InstalledRegistryAgent> {
  const platformKey = options.platformKey ?? registryPlatformKey();
  const planned = planRegistryInstall(options.agent, platformKey);
  if (!planned.ok) throw new Error(planned.reason);
  const root = managedAgentsRoot(options.configDir);
  const dir = join(root, options.agent.id);
  if (!/^[a-z0-9][a-z0-9._-]{0,99}$/iu.test(options.agent.id) || !insideDirectory(root, resolve(dir))) {
    throw new Error("The registry gave an agent id that cannot be used as a folder name.");
  }
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    if (planned.plan.kind === "binary") return await installBinary(options, platformKey, dir, planned.plan.version);
    return await installNpm(options, dir, planned.plan.version);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function installBinary(options: InstallOptions, platformKey: string, dir: string, version: string): Promise<InstalledRegistryAgent> {
  const target = options.agent.distribution.binary?.[platformKey];
  if (!target) throw new Error(`The registry lists no download for ${platformKey}.`);
  requireHttps(target.archive, "The download address");
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const response = await fetchImpl(target.archive);
  if (!response.ok) throw new Error(`The download answered HTTP ${response.status}.`);
  const bytes = await boundedBytes(response, ACP_DOWNLOAD_MAX_BYTES);
  if (target.sha256) {
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual.toLowerCase() !== target.sha256.toLowerCase()) {
      throw new Error(`The download's SHA-256 (${actual}) does not match the registry's (${target.sha256.toLowerCase()}); it was discarded.`);
    }
  }
  const urlPath = new URL(target.archive).pathname.toLowerCase();
  const isArchive = /\.(tar\.gz|tgz|tar|zip)$/u.test(urlPath);
  const commandRelative = target.cmd.replace(/^\.\//u, "");
  if (commandRelative.split(/[\\/]/u).includes("..") || isAbsolute(commandRelative)) {
    throw new Error("The registry's command path leaves the install folder.");
  }
  if (isArchive) {
    const archivePath = join(dir, urlPath.endsWith(".zip") ? ".download.zip" : ".download.tar");
    await writeFile(archivePath, bytes, { mode: 0o600 });
    await assertSafeArchive(archivePath, dir);
    const extracted = archivePath.endsWith(".zip")
      ? await run("unzip", ["-q", "-o", archivePath, "-d", dir], dir, 300_000)
      : await run("tar", ["-xf", archivePath, "-C", dir], dir, 300_000);
    await rm(archivePath, { force: true });
    if (extracted.code !== 0) throw new Error(`The archive could not be extracted: ${extracted.output.trim()}`);
  } else {
    await writeFile(join(dir, commandRelative), bytes, { mode: 0o755 });
  }
  const command = resolve(dir, commandRelative);
  if (!insideDirectory(resolve(dir), command)) throw new Error("The registry's command path leaves the install folder.");
  const info = await stat(command).catch(() => null);
  if (!info?.isFile()) throw new Error(`The download did not contain ${target.cmd}.`);
  // Resolve symlinks so a link inside the archive cannot point the command outside the folder.
  const real = await realpath(command);
  if (!insideDirectory(await realpath(dir), real)) throw new Error("The command is a link that leaves the install folder.");
  await chmod(command, 0o755);
  return { command, args: [...(target.args ?? [])], version, managedDir: dir };
}

async function installNpm(options: InstallOptions, dir: string, version: string): Promise<InstalledRegistryAgent> {
  const npx = options.agent.distribution.npx;
  if (!npx) throw new Error("The registry lists no npm package.");
  const npm = options.npmCommand ?? "npm";
  const result = await run(npm, ["install", "--prefix", dir, "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", npx.package], dir, 600_000);
  if (result.code !== 0) throw new Error(`npm install failed: ${result.output.trim() || `exit ${String(result.code)}`}`);
  const binDir = join(dir, "node_modules", ".bin");
  const entries = await readdir(binDir).catch(() => [] as string[]);
  const packageName = npx.package.slice(0, npx.package.lastIndexOf("@"));
  const short = packageName.split("/").pop() ?? packageName;
  const bin = entries.find((name) => name === short) ?? entries.find((name) => !name.endsWith(".cmd") && !name.endsWith(".ps1"));
  if (!bin) throw new Error("The package installed no command.");
  return { command: join(binDir, bin), args: [...(npx.args ?? [])], version, managedDir: dir };
}

/** Deletes a managed folder, only when it lies inside the managed root. Returns whether it deleted. */
export async function removeManagedAgentFolder(configDir: string, managedDir: string): Promise<boolean> {
  const root = resolve(managedAgentsRoot(configDir));
  const target = resolve(managedDir);
  if (!insideDirectory(root, target) || dirname(target) !== root) return false;
  await rm(target, { recursive: true, force: true });
  return true;
}
