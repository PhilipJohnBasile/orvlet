// Argument parsing for `orvlet music-video` (specs/music-video-assembly.md "Commands").
export class UsageError extends Error {}

export interface Options {
  positional: string[];
  single: Map<string, string>;
  repeated: Map<string, string[]>;
  flags: Set<string>;
}

const VALUE_FLAGS = new Set([
  "--lyrics", "--out", "--shot-beats", "--min-shot", "--max-shot", "--size", "--video", "--shot", "--file",
  "--reason", "--consent-subject", "--consent-by", "--name",
  "--align-endpoint", "--align-token-env", "--align-model", "--align-qwen3", "--align-vocals-model-dir", "--align-python",
  "--image-endpoint", "--image-token-env", "--image-model", "--image-size", "--image-steps", "--image-seed", "--style",
  "--reference-strength", "--external-consent-by", "--max-requests", "--tempo", "--first-beat",
]);
const REPEATED_FLAGS = new Set(["--visual", "--prompt", "--reference"]);
const BOOLEAN_FLAGS = new Set(["--json", "--align-lyrics", "--generate-visuals", "--generate", "--condition-on-reference"]);
const REFUSED_FLAGS = new Map([
  ["--lip-sync", "Lip synchronization is not supported: a soundtrack-aligned edit cannot claim lip sync."],
  ["--audio-conditioning", "Audio-conditioned or joint audio/video generation is not supported by this command."],
]);

export function parseOptions(argv: readonly string[]): Options {
  const options: Options = { positional: [], single: new Map(), repeated: new Map(), flags: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const refusal = REFUSED_FLAGS.get(arg);
    if (refusal !== undefined) throw new UsageError(refusal);
    if (BOOLEAN_FLAGS.has(arg)) options.flags.add(arg);
    else if (VALUE_FLAGS.has(arg) || REPEATED_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError(`${arg} needs a value.`);
      i += 1;
      if (REPEATED_FLAGS.has(arg)) options.repeated.set(arg, [...(options.repeated.get(arg) ?? []), value]);
      else options.single.set(arg, value);
    } else if (arg.startsWith("--")) throw new UsageError(`Unknown option ${arg}.`);
    else options.positional.push(arg);
  }
  return options;
}

export function pairs(values: readonly string[] | undefined, flag: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const value of values ?? []) {
    const at = value.indexOf("=");
    if (at <= 0) throw new UsageError(`${flag} expects SHOT=VALUE, got "${value}".`);
    out.set(value.slice(0, at), value.slice(at + 1));
  }
  return out;
}

export function numberOption(options: Options, flag: string): number | undefined {
  const raw = options.single.get(flag);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new UsageError(`${flag} must be a positive number.`);
  return value;
}

export function required(options: Options, flag: string): string {
  const value = options.single.get(flag);
  if (value === undefined) throw new UsageError(`${flag} is required.`);
  return value;
}

export function integerOption(options: Options, flag: string, minimum = 0): number | undefined {
  const raw = options.single.get(flag);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) throw new UsageError(`${flag} must be a whole number of at least ${minimum}.`);
  return value;
}
