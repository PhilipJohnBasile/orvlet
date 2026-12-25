// Shared command context and option shape for `orvlet sound` (specs/sound-timeline.md).
export interface SoundCommandContext {
  argv: readonly string[];
  stdin?: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  cwd: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  /** Aborts an in-flight external request; the job is recorded as canceled. */
  signal?: AbortSignal;
}

export interface SoundOptions {
  cwd?: string;
  name?: string;
  rate?: string;
  route?: string;
  kind?: string;
  duration?: string;
  seed?: string;
  loop?: boolean;
  id?: string;
  prompt?: string;
  endpoint?: string;
  "accept-upload"?: boolean;
  "max-cost-usd"?: string;
  "api-key-env"?: string;
  "timeout-s"?: string;
  asset?: string;
  track?: string;
  at?: string;
  offset?: string;
  "fade-in"?: string;
  "fade-out"?: string;
  "gain-db"?: string;
  "target-lufs"?: string;
  mute?: boolean;
  unmute?: boolean;
  clip?: string;
  out?: string;
  export?: string;
  "allow-clip"?: boolean;
  json?: boolean;
  python?: string;
  "model-dir"?: string;
  "codec-dir"?: string;
  "accept-immutable-models"?: boolean;
  "idle-s"?: string;
  help?: boolean;
}

export const SOUND_EXIT_USAGE = 2;

export class SoundUsageError extends Error {}

export function numberOption(value: string | undefined, label: string, fallback?: number): number {
  if (value === undefined) {
    if (fallback === undefined) throw new SoundUsageError(`${label} is required.`);
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new SoundUsageError(`${label} must be a number (got "${value}").`);
  return parsed;
}
