// `orvlet engine profile-coreml|bandwidth-reference [--engine PATH] [options]`
// (specs/coreml-compute-plan-profiler.md, "Command-line entry";
// specs/orvlet-engine-effective-bandwidth-v153-row-1110.md, "Controlled reference workload"): runs the
// engine executable's one-shot developer command with the remaining options unchanged and passes its
// output and exit status through. It starts no daemon, needs no running engine, sends no token and
// makes no network request.
import { spawn } from "node:child_process";
import { engineExecutableCandidates, firstExecutable } from "../engine-daemon/command.js";

export const ENGINE_TOOL_COMMANDS = [
  "profile-coreml",
  "bandwidth-reference",
  "kernel-contract",
  "lora-merge",
  "lora-merge-check",
] as const;

export function isEngineToolCommand(name: string | undefined): boolean {
  return (ENGINE_TOOL_COMMANDS as readonly string[]).includes(name ?? "");
}

export const ENGINE_TOOLS_USAGE = [
  "  profile-coreml [--engine PATH] --model M --input JSON [--warmups N] [--runs N] [--output FILE]",
  "                                          Core ML placement, relative cost and latency per compute unit",
  "                                          for a local model (orvlet engine profile-coreml --help)",
  "  bandwidth-reference [--engine PATH]     the read throughput a controlled Metal workload achieves on this Mac",
  "  kernel-contract [--engine PATH] [--json] [--tamper-control]",
  "                                          five-gate contract over the engine's registered Metal kernels",
  "  lora-merge [--engine PATH] MODEL ADAPTER OUT [...]",
  "                                          fold a PEFT LoRA adapter into a 4-bit MLX checkpoint (orvlet lora-merge --help)",
  "  lora-merge-check [--engine PATH] MODEL ADAPTER OUT [--base DENSE]",
  "",
].join("\n");

export interface EngineToolContext {
  /** Arguments after `engine`: the tool name, then its options. */
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Candidate engine executables when neither --engine nor $ORVLET_ENGINE_EXECUTABLE names one. */
  defaultEngineCandidates?: readonly string[];
}

/** Takes `--engine PATH` (or `--engine=PATH`) out of the options; everything else is passed on as is. */
export function splitEngineOption(argv: readonly string[]): { engine?: string; rest: string[] } | { error: string } {
  const rest: string[] = [];
  let engine: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--engine" || arg.startsWith("--engine=")) {
      if (engine !== undefined) return { error: "--engine is given more than once." };
      const value = arg === "--engine" ? argv[++index] : arg.slice("--engine=".length);
      if (!value) return { error: "--engine needs a path." };
      engine = value;
      continue;
    }
    rest.push(arg);
  }
  return engine === undefined ? { rest } : { engine, rest };
}

export async function runEngineToolCommand(context: EngineToolContext): Promise<number> {
  const [command = "", ...options] = context.argv;
  if (!isEngineToolCommand(command)) {
    context.stderr.write(`Unknown engine command: ${command}\n`);
    return 2;
  }
  const split = splitEngineOption(options);
  if ("error" in split) {
    context.stderr.write(`${split.error}\n\nUsage:\n${ENGINE_TOOLS_USAGE}`);
    return 2;
  }
  const candidates = engineExecutableCandidates(context.env, split.engine, context.defaultEngineCandidates);
  const executable = await firstExecutable(candidates);
  if (!executable) {
    context.stderr.write(
      `No Orvlet Engine executable found. Looked at:\n${candidates.map((path) => `  ${path}`).join("\n")}\nInstall Orvlet or name the engine with --engine PATH.\n`,
    );
    return 1;
  }
  return new Promise<number>((resolve) => {
    const child = spawn(executable, [command, ...split.rest], { env: context.env, stdio: ["ignore", "pipe", "pipe"] });
    const stop = () => child.kill("SIGTERM");
    context.signal?.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (chunk: Buffer) => context.stdout.write(chunk));
    child.stderr.on("data", (chunk: Buffer) => context.stderr.write(chunk));
    child.once("error", (error) => {
      context.signal?.removeEventListener("abort", stop);
      context.stderr.write(`Could not run the Orvlet Engine: ${error.message}\n`);
      resolve(1);
    });
    child.once("close", (code, signal) => {
      context.signal?.removeEventListener("abort", stop);
      // A crash inside a system framework (Core ML segfaults on some malformed models) leaves no
      // message of its own; say so instead of failing silently. A requested stop stays quiet.
      if (code === null && signal && !context.signal?.aborted) {
        context.stderr.write(`The Orvlet Engine ${command} process ended on ${signal} without a result; the model or input was not qualified.\n`);
      }
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}
