// Ring groups (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md, "Ring groups in
// Settings"): read-only checks of the chosen group file, pairing secret file and model folder, and
// the projection of a test answer. The secret's bytes are read only to check their format and are
// never returned; the projection carries `ownerOnly` and `valid`.
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import {
  mlxRingLinkWarnings,
  type MlxRingLocalInterface,
  mlxRingGroupFileSchema,
  mlxRingGroupProblem,
  type MlxRingState,
  type MlxRingTestResult,
} from "@orvlet/shared/orvlet-engine-mlx-ring";

const MAX_GROUP_FILE_BYTES = 64 * 1024;
const MAX_SECRET_FILE_BYTES = 256;

export interface MlxRingInspection {
  group?: MlxRingState["group"];
  groupProblem?: string;
  linkWarnings?: string[];
  secret?: MlxRingState["secret"];
  model?: MlxRingState["model"];
}

export function mlxRingErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function boundedText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export async function inspectMlxRingFiles(paths: { groupFilePath?: string; pskFilePath?: string; modelDirectory?: string }): Promise<MlxRingInspection> {
  const next: MlxRingInspection = {};
  if (paths.groupFilePath) {
    try {
      next.group = await inspectGroup(paths.groupFilePath);
      // Row 2399: the ring link warnings only describe ring endpoints; JACCL uses the devices matrix.
      if (next.group.backend !== "jaccl") {
        const warnings = mlxRingLinkWarnings(next.group.ranks, await localInterfaces());
        if (warnings.length > 0) next.linkWarnings = warnings;
      }
    } catch (error) {
      next.groupProblem = (error as NodeJS.ErrnoException).code === "ENOENT" ? "The group file does not exist." : boundedText(mlxRingErrorMessage(error), 500);
    }
  }
  if (paths.pskFilePath) next.secret = await inspectSecret(paths.pskFilePath);
  if (paths.modelDirectory) next.model = await inspectModel(paths.modelDirectory);
  return next;
}

async function inspectGroup(path: string): Promise<NonNullable<MlxRingState["group"]>> {
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_GROUP_FILE_BYTES) throw new Error("The group file is not a small regular file.");
  const parsed = mlxRingGroupFileSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
  if (!parsed.success) throw new Error("The file is not a ring group configuration (groupID, ranks, allowLoopback).");
  const problem = mlxRingGroupProblem(parsed.data);
  if (problem) throw new Error(problem);
  return {
    groupID: parsed.data.groupID,
    size: parsed.data.ranks.length,
    allowLoopback: parsed.data.allowLoopback === true,
    allLoopback: parsed.data.ranks.every((endpoint) => endpoint.host === "127.0.0.1"),
    ...(parsed.data.backend ? { backend: parsed.data.backend } : {}),
    ...(parsed.data.jaccl ? { jacclDevicesFile: parsed.data.jaccl.devicesFile, jacclCoordinator: parsed.data.jaccl.coordinator } : {}),
    ranks: parsed.data.ranks.map((endpoint, rank) => ({ rank, host: endpoint.host, port: endpoint.port })),
  };
}

/** Ownership, mode and format only. The bytes are read to check their format and then dropped. */
async function inspectSecret(path: string): Promise<NonNullable<MlxRingState["secret"]>> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) return { ownerOnly: false, valid: false, problem: "The pairing secret must be a regular file, not a link or folder." };
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid) return { ownerOnly: false, valid: false, problem: "The pairing secret file must belong to this user." };
    if ((info.mode & 0o077) !== 0) return { ownerOnly: false, valid: false, problem: "The pairing secret file must be readable by its owner only (chmod 600)." };
    if (info.size > MAX_SECRET_FILE_BYTES) return { ownerOnly: true, valid: false, problem: "The pairing secret file is too large." };
    const valid = /^[0-9a-f]{64}$/u.test((await readFile(path, "utf8")).trim());
    return valid ? { ownerOnly: true, valid: true } : { ownerOnly: true, valid: false, problem: "The pairing secret must be 64 lowercase hexadecimal characters (openssl rand -hex 32)." };
  } catch (error) {
    return { ownerOnly: false, valid: false, problem: (error as NodeJS.ErrnoException).code === "ENOENT" ? "The pairing secret file does not exist." : "The pairing secret file could not be read." };
  }
}

async function inspectModel(directory: string): Promise<NonNullable<MlxRingState["model"]>> {
  const name = boundedText(basename(directory), 255);
  try {
    const config = JSON.parse(await readFile(join(directory, "config.json"), "utf8")) as { model_type?: unknown; text_config?: unknown };
    if (config.model_type !== "qwen3" || config.text_config !== undefined) {
      return { name, problem: "Ring groups serve Qwen3 dense MLX models (model_type \"qwen3\")." };
    }
    const files = await readdir(directory);
    if (!files.some((file) => file.endsWith(".safetensors"))) return { name, problem: "The model folder has no safetensors file." };
    return { name };
  } catch {
    return { name, problem: "The model folder has no readable config.json." };
  }
}

/** The answer text, finish reason, completion tokens and `usage.distributed` of a test answer. */
export function mlxRingTestResult(body: Record<string, unknown>, at: number): MlxRingTestResult {
  const choice = (Array.isArray(body.choices) ? body.choices[0] : undefined) as { message?: { content?: unknown }; finish_reason?: unknown } | undefined;
  const usage = (body.usage ?? {}) as { completion_tokens?: unknown; distributed?: Record<string, unknown> };
  const distributed = usage.distributed;
  const ranks = Array.isArray(distributed?.ranks) ? (distributed.ranks as Array<Record<string, unknown>>) : [];
  return {
    ok: true,
    at,
    text: boundedText(typeof choice?.message?.content === "string" ? choice.message.content : "", 20_000),
    ...(typeof choice?.finish_reason === "string" ? { finishReason: boundedText(choice.finish_reason, 32) } : {}),
    ...(typeof usage.completion_tokens === "number" ? { completionTokens: usage.completion_tokens } : {}),
    ...(distributed
      ? {
          distributed: {
            backend: String(distributed.backend ?? ""),
            size: Number(distributed.size ?? 0),
            turn: Number(distributed.turn ?? 0),
            sampling: String(distributed.sampling ?? ""),
            decodeTokensPerSecond: Number(distributed.decode_tokens_per_second ?? 0),
            ranks: ranks.slice(0, 8).map((rank) => ({
              rank: Number(rank.rank ?? 0),
              firstLayer: Number(rank.first_layer ?? 0),
              endLayerExclusive: Number(rank.end_layer_exclusive ?? 0),
              stepsServed: Number(rank.steps_served ?? 0),
            })),
          },
        }
      : {}),
  };
}

/** This Mac's IPv4 interfaces, tagged Wi-Fi or Thunderbolt Bridge from `networksetup -listallhardwareports` (macOS). */
export async function localInterfaces(): Promise<MlxRingLocalInterface[]> {
  const kinds = new Map<string, MlxRingLocalInterface["kind"]>();
  if (process.platform === "darwin") {
    const ports = await new Promise<string>((resolveText) => {
      execFile("/usr/sbin/networksetup", ["-listallhardwareports"], { timeout: 3_000, encoding: "utf8" }, (error, stdout) => resolveText(error ? "" : stdout));
    });
    for (const block of ports.split(/\n\s*\n/u)) {
      const port = /Hardware Port: (.+)/u.exec(block)?.[1] ?? "";
      const device = /Device: (\S+)/u.exec(block)?.[1];
      if (!device) continue;
      if (/Wi-?Fi|AirPort/iu.test(port)) kinds.set(device, "wifi");
      else if (/Thunderbolt Bridge/iu.test(port)) kinds.set(device, "thunderbolt-bridge");
    }
  }
  const found: MlxRingLocalInterface[] = [];
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const entry of addresses ?? []) if (entry.family === "IPv4") found.push({ name, address: entry.address, kind: kinds.get(name) ?? "other" });
  }
  return found;
}
