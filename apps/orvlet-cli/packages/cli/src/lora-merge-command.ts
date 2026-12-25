// `orvlet lora-merge` and `orvlet lora-merge-check` (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1705):
// run the Orvlet Engine's `lora-merge` / `lora-merge-check` on real checkpoint folders (a 4-bit MLX
// affine MODEL, a PEFT LoRA ADAPTER folder and a new OUT folder). Paths are resolved against the
// working directory; every other option is passed to the engine unchanged.
import { resolve } from "node:path";

import { runEngineToolCommand } from "./engine-tools/command.js";

export const LORA_MERGE_USAGE = `Usage:
  orvlet lora-merge MODEL ADAPTER OUT [--quantize --base DENSE] [--damp X] [--calibration FILE | --no-calibration] [--engine PATH]
  orvlet lora-merge-check MODEL ADAPTER OUT [--base DENSE] [--calibration FILE | --no-calibration] [--engine PATH]
  orvlet lora-merge check MODEL ADAPTER OUT [--base DENSE] [--calibration FILE | --no-calibration] [--engine PATH]
MODEL is a 4-bit MLX affine checkpoint folder, ADAPTER a PEFT LoRA folder (adapter_config.json and
adapter_model.safetensors) and OUT a new folder. The engine prints a JSON record.
`;

const pathOptions = new Set(["--base", "--calibration", "--engine"]);

export async function runLoRAMergeCommand(context: {
  argv: readonly string[];
  cwd: string;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  check?: boolean;
  defaultEngineCandidates?: readonly string[];
}): Promise<number> {
  const explicit = context.argv[0] === "merge" || context.argv[0] === "check";
  const check = context.check === true || context.argv[0] === "check";
  const rest = explicit ? context.argv.slice(1) : [...context.argv];
  if (rest.includes("--help") || rest.includes("-h")) {
    context.stdout.write(LORA_MERGE_USAGE);
    return 0;
  }
  const argv: string[] = [];
  let positional = 0;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (pathOptions.has(arg)) {
      const value = rest[index + 1];
      if (!value) {
        context.stderr.write(`${arg} needs a value.\n\n${LORA_MERGE_USAGE}`);
        return 2;
      }
      argv.push(arg, resolve(context.cwd, value));
      index += 1;
    } else if (arg.startsWith("--")) {
      argv.push(arg);
      if (arg === "--damp" && rest[index + 1] !== undefined) argv.push(rest[++index]!);
    } else {
      argv.push(resolve(context.cwd, arg));
      positional += 1;
    }
  }
  if (positional !== 3) {
    context.stderr.write(LORA_MERGE_USAGE);
    return 2;
  }
  return runEngineToolCommand({
    argv: [check ? "lora-merge-check" : "lora-merge", ...argv],
    stdout: context.stdout,
    stderr: context.stderr,
    env: context.env ?? process.env,
    defaultEngineCandidates: context.defaultEngineCandidates,
  });
}
