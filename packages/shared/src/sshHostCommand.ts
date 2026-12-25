/**
 * Output of the SSH connection form's Host command (specs/ssh-remote-workspaces.md, "Host chosen by
 * a command"). Pure. The output only names a host; it is validated as data and never executed.
 */
import { parseProxyJump } from "./sshJumpHostRouting.js";
import { isValidSshHostName } from "./sshHostKeyPrompt.js";

export const SSH_HOST_COMMAND_MAX_CHARS = 1_024;
export const SSH_HOST_COMMAND_TIMEOUT_MS = 60_000;
export const SSH_HOST_COMMAND_MAX_OUTPUT_BYTES = 64 * 1024;

export interface ResolvedSshHost {
  host: string;
  port?: number;
  username: string;
}

export type SshHostCommandResolution =
  | ({ ok: true } & ResolvedSshHost)
  | { ok: false; error: string };

/** A usable command line, or an error message. */
export function validateSshHostCommand(command: unknown): { ok: true; command: string } | { ok: false; error: string } {
  if (typeof command !== "string" || !command.trim()) return { ok: false, error: "The host command is empty." };
  const text = command.trim();
  if (text.length > SSH_HOST_COMMAND_MAX_CHARS) return { ok: false, error: `The host command is longer than ${SSH_HOST_COMMAND_MAX_CHARS} characters.` };
  if (text.includes("\0")) return { ok: false, error: "The host command contains an unsupported character." };
  return { ok: true, command: text };
}

export function parseSshHostCommandOutput(stdout: string, fallbackUsername: string): SshHostCommandResolution {
  const line = stdout.split(/\r?\n/u).map((part) => part.trim()).find((part) => part.length > 0);
  if (!line) return { ok: false, error: "The host command printed no host." };
  if (line.includes(",")) return { ok: false, error: "The host command must print one host, not a list." };
  const parsed = parseProxyJump(line, fallbackUsername.trim());
  if (parsed.error) return { ok: false, error: `The host command printed "${line.slice(0, 80)}": ${parsed.error}` };
  const hop = parsed.hops[0];
  if (parsed.hops.length !== 1 || !hop) return { ok: false, error: "The host command printed no host." };
  if (hop.host.startsWith("-") || !isValidSshHostName(hop.host)) {
    return { ok: false, error: `The host command printed "${line.slice(0, 80)}", which is not a valid SSH host name.` };
  }
  return { ok: true, host: hop.host, ...(hop.port ? { port: hop.port } : {}), username: hop.username };
}
