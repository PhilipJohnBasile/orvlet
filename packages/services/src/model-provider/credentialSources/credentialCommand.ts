// Runs a user-configured credential command without a shell (specs/cloud-provider-credentials.md,
// "API key helper"). Used by the API key helper and by AWS `credential_process`.
//
// The command's output is a secret: it is returned to the caller only, never logged, and never
// included in an error message. Standard error is discarded for the same reason.

import { spawn } from "node:child_process";

export const CREDENTIAL_COMMAND_MAX_OUTPUT_BYTES = 16 * 1024;

export class CredentialSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialSourceError";
  }
}

export interface CredentialCommandOptions {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  /** How the command is named in messages ("The API key helper", "The AWS credential_process"). */
  readonly label: string;
  /** Largest accepted standard output; larger output fails. */
  readonly maxOutputBytes?: number;
}

function secondsText(ms: number): string {
  const seconds = Math.round(ms / 100) / 10;
  return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

/** Runs the command and resolves with its standard output (untrimmed). */
export function runCredentialCommand(options: CredentialCommandOptions): Promise<string> {
  const maxOutput = options.maxOutputBytes ?? CREDENTIAL_COMMAND_MAX_OUTPUT_BYTES;
  const [program, ...args] = options.argv;
  if (!program) return Promise.reject(new CredentialSourceError(`${options.label} has no command.`));
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, args, {
        shell: false,
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      reject(new CredentialSourceError(`${options.label} could not be started. Check the command in the provider settings.`));
      return;
    }
    const finish = (error: CredentialSourceError | undefined, output?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(output ?? "");
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new CredentialSourceError(`${options.label} did not finish within ${secondsText(options.timeoutMs)}.`));
    }, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutput) {
        child.kill("SIGKILL");
        finish(new CredentialSourceError(`${options.label} printed more than ${Math.round(maxOutput / 1024)} KB.`));
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(
        new CredentialSourceError(
          error.code === "ENOENT"
            ? `${options.label} program was not found. Check the command in the provider settings.`
            : `${options.label} could not be started. Check the command in the provider settings.`,
        ),
      );
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        finish(undefined, Buffer.concat(chunks).toString("utf8"));
      } else {
        finish(
          new CredentialSourceError(
            code === null
              ? `${options.label} was stopped by signal ${signal ?? "unknown"}.`
              : `${options.label} exited with code ${code}.`,
          ),
        );
      }
    });
  });
}

/** A helper's key: its trimmed output, which must be one non-empty line. */
export function parseHelperKey(output: string, label: string): string {
  const key = output.trim();
  if (!key || /[\r\n]/u.test(key)) {
    throw new CredentialSourceError(`${label} must print only the key on one line.`);
  }
  return key;
}
