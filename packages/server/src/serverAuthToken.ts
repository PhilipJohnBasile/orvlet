import { ORVLET_SERVER_AUTH_TOKEN_ENV_KEY } from "@orvlet/shared/server-http-boot";

/**
 * Set by `orvlet --web` (specs/standalone-desktop.md): the token arrives as the first line on standard
 * input, never in the environment, where same-user processes could read it (`ps eww`,
 * `KERN_PROCARGS2`).
 */
export const ORVLET_SERVER_AUTH_TOKEN_STDIN_ENV_KEY = "ORVLET_SERVER_AUTH_TOKEN_STDIN";
const TOKEN_READ_TIMEOUT_MS = 10_000;
const MAX_TOKEN_BYTES = 4096;

/**
 * Reads a token given in the environment once and removes it from `env`, so no agent, terminal, MCP
 * server or hook started later by this process inherits it. Children that copy an environment also
 * drop it by name (`sanitizeOrvletRuntimeEnv`). Kept for `packages/server`'s own development start.
 */
export function takeServerAuthToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = env[ORVLET_SERVER_AUTH_TOKEN_ENV_KEY]?.trim() || undefined;
  delete env[ORVLET_SERVER_AUTH_TOKEN_ENV_KEY];
  return token;
}

/** Whether the token comes on standard input; the marker is removed from `env` either way. */
export function takeServerAuthTokenStdinFlag(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env[ORVLET_SERVER_AUTH_TOKEN_STDIN_ENV_KEY] === "1";
  delete env[ORVLET_SERVER_AUTH_TOKEN_STDIN_ENV_KEY];
  return flag;
}

/** The first line of `input` (the token). Fails when it is empty, too long or does not arrive. */
export function readServerAuthTokenLine(input: NodeJS.ReadableStream, timeoutMs = TOKEN_READ_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const finish = (error: Error | undefined, token?: string) => {
      clearTimeout(timer);
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      input.pause();
      if (error) reject(error);
      else resolve(token!);
    };
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const token = buffer.slice(0, newline).trim();
        finish(token ? undefined : new Error("The server's access token was empty."), token);
      } else if (buffer.length > MAX_TOKEN_BYTES) {
        finish(new Error("The server's access token was too long."));
      }
    };
    const onEnd = () => {
      const token = buffer.trim();
      finish(token ? undefined : new Error("The server's access token did not arrive on standard input."), token);
    };
    const onError = (error: Error) => finish(error);
    const timer = setTimeout(() => finish(new Error("The server's access token did not arrive on standard input.")), timeoutMs);
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onError);
    input.resume();
  });
}
