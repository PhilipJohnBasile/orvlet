// Engine builds (specs/agent-built-inference-engines.md, "Run contract"): reads the checkpoint and
// the target machine without changing either. Every checkpoint file is hashed; tokenizer, chat
// template, configuration, sampling defaults and license facts come from the checkpoint's own files.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CheckpointIdentity, PhysicalLimits, TargetIdentity } from "../domain/engineBuildModel.js";
import { canonicalJson } from "../domain/engineBuildModel.js";
import type { EngineBuildInspectorPort } from "../app/ports.js";

const run = promisify(execFile);

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  const text = await readFile(path, "utf8").catch(() => null);
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function declaredLicense(readme: string | null): string | null {
  const match = readme?.match(/^license:\s*([^\n]+)$/m);
  return match?.[1]?.trim() ?? null;
}

export class EngineBuildInspector implements EngineBuildInspectorPort {
  sha256File(path: string): Promise<string> {
    return sha256File(path);
  }

  async inspectCheckpoint(modelPath: string): Promise<CheckpointIdentity> {
    const names = (await readdir(modelPath)).filter((name) => !name.startsWith(".")).sort();
    const files: CheckpointIdentity["files"] = [];
    let weightBytes = 0;
    for (const name of names) {
      const path = join(modelPath, name);
      const info = await stat(path);
      if (!info.isFile()) continue;
      files.push({ name, bytes: info.size, sha256: await sha256File(path) });
      if (name.endsWith(".safetensors")) weightBytes += info.size;
    }
    if (files.length === 0 || weightBytes === 0) throw new Error("The checkpoint folder has no safetensors weights.");
    const config = await readJson(join(modelPath, "config.json"));
    if (!config) throw new Error("The checkpoint has no config.json.");
    const tokenizerConfig = await readJson(join(modelPath, "tokenizer_config.json"));
    const template = typeof tokenizerConfig?.chat_template === "string" ? tokenizerConfig.chat_template : null;
    const eos = tokenizerConfig?.eos_token;
    const quantization = config.quantization && typeof config.quantization === "object"
      ? canonicalJson(config.quantization) : null;
    const readme = await readFile(join(modelPath, "README.md"), "utf8").catch(() => null);
    const licenseFile = files.find((file) => /^licen[cs]e(\.|$)/i.test(file.name)) ?? null;
    const number = (key: string) => (typeof config[key] === "number" ? config[key] as number : 0);
    const digest = createHash("sha256").update(canonicalJson(files)).digest("hex");
    return {
      path: modelPath,
      files,
      digest,
      config: {
        modelType: typeof config.model_type === "string" ? config.model_type : "unknown",
        layers: number("num_hidden_layers"),
        hiddenSize: number("hidden_size"),
        vocabSize: number("vocab_size"),
        quantization,
      },
      tokenizer: {
        tokenizerSha256: files.find((file) => file.name === "tokenizer.json")?.sha256 ?? null,
        chatTemplateSha256: template ? createHash("sha256").update(template).digest("hex") : null,
        eosTokens: typeof eos === "string" ? [eos] : [],
      },
      samplingDefaults: await readJson(join(modelPath, "generation_config.json")),
      license: { file: licenseFile?.name ?? null, sha256: licenseFile?.sha256 ?? null, declared: declaredLicense(readme) },
      weightBytes,
    };
  }

  async inspectTarget(engineBinary: string): Promise<TargetIdentity> {
    const text = async (file: string, args: string[]) => (await run(file, args, { timeout: 15_000 })).stdout.trim();
    const chip = await text("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"]);
    const memory = Number(await text("/usr/sbin/sysctl", ["-n", "hw.memsize"]));
    const product = await text("/usr/bin/sw_vers", ["-productVersion"]);
    const build = await text("/usr/bin/sw_vers", ["-buildVersion"]);
    const version = await text(engineBinary, ["--version"]);
    return {
      chip,
      osVersion: `macOS ${product} (${build})`,
      physicalMemoryBytes: memory,
      engine: { path: engineBinary, sha256: await sha256File(engineBinary), version },
      toolchain: `${version}; MLX Swift as pinned by the engine's Package.resolved`,
    };
  }

  /** Measured memory bandwidth from the engine's own bandwidth reference, and the decode ceiling. */
  async physicalLimits(engineBinary: string, weightBytes: number): Promise<PhysicalLimits> {
    const { stdout } = await run(engineBinary, ["bandwidth-reference"], { timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
    const report = JSON.parse(stdout) as { medianGBps?: unknown; runs?: unknown; chip?: unknown };
    if (typeof report.medianGBps !== "number" || !(report.medianGBps > 0)) throw new Error("The bandwidth reference did not report a bandwidth.");
    const bytesPerSecond = report.medianGBps * 1e9;
    return {
      memoryBandwidthBytesPerSecond: bytesPerSecond,
      bandwidthSource: `orvlet-engine bandwidth-reference median of ${String(report.runs)} runs (a controlled Metal read workload, not a hardware counter)`,
      weightBytes,
      decodeCeilingTokensPerSecond: bytesPerSecond / weightBytes,
    };
  }
}
