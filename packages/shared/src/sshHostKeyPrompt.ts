/**
 * SSH host key refusals as they travel from the Host to the renderer (specs/ssh-host-key-verification.md).
 *
 * The Host → Main → renderer path carries only an error message, so the structured problem is
 * appended as one marker line and validated again when it is parsed. Browser-safe: no Node APIs.
 */
import { z } from "zod";

export const SSH_HOST_KEY_ERROR_MARKER = "[orvlet-ssh-host-key]";

export type SshHostKeyProblemKind = "unknown" | "changed" | "revoked";

/** Where a conflicting key was found. */
export type SshKnownHostsSource = "orvlet" | "user" | "system";

export interface SshHostKeyProblem {
  kind: SshHostKeyProblemKind;
  host: string;
  port: number;
  keyType: string;
  /** `SHA256:` + unpadded base64, as OpenSSH prints it. */
  fingerprint: string;
  /** For `changed`/`revoked`: the file and line holding the conflicting or revoking entry. */
  conflict?: { source: SshKnownHostsSource; path: string; line: number; keyType: string; fingerprint: string };
}

/** A user's answer to an unknown-host prompt, sent back with the retried connection. */
export interface SshConfirmedHostKey {
  host: string;
  port: number;
  fingerprint: string;
}

const problemSchema = z.object({
  kind: z.enum(["unknown", "changed", "revoked"]),
  host: z.string().min(1),
  port: z.number().int().positive().max(65535),
  keyType: z.string().min(1),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]+$/u),
  conflict: z
    .object({
      source: z.enum(["orvlet", "user", "system"]),
      path: z.string(),
      line: z.number().int().nonnegative(),
      keyType: z.string(),
      fingerprint: z.string(),
    })
    .optional(),
});

/**
 * A host name that can be stored in a known_hosts file without acting as a pattern: no pattern
 * characters (`,*?!`), whitespace, control characters or known_hosts markers (`|`, `@`, `[`, `#`).
 */
export function isValidSshHostName(host: string): boolean {
  const value = host.trim();
  // oxlint-disable-next-line eslint(no-control-regex)
  return value.length > 0 && value.length <= 255 && !/[,*?!\s#\u0000-\u001f\u007f]/u.test(value) && !/^[|@[]/u.test(value);
}

/** `host` for port 22, `[host]:port` otherwise, as known_hosts files and `ssh-keygen -R` use it. */
export function formatSshKnownHostName(host: string, port: number): string {
  const normalized = host.trim().toLowerCase();
  return port === 22 ? normalized : `[${normalized}]:${port}`;
}

function describeProblem(problem: SshHostKeyProblem): string {
  const name = formatSshKnownHostName(problem.host, problem.port);
  switch (problem.kind) {
    case "unknown":
      return `The authenticity of host ${name} can't be established. Its ${problem.keyType} key fingerprint is ${problem.fingerprint}. Confirm the fingerprint to trust this host.`;
    case "revoked":
      return `The host key of ${name} (${problem.keyType} ${problem.fingerprint}) is marked as revoked${problem.conflict ? ` in ${problem.conflict.path} line ${problem.conflict.line}` : ""}. Orvlet refused to connect.`;
    case "changed": {
      const where = problem.conflict
        ? ` The known ${problem.conflict.keyType} key ${problem.conflict.fingerprint} is in ${problem.conflict.path} line ${problem.conflict.line}.`
        : "";
      const remedy =
        problem.conflict?.source === "orvlet"
          ? " If the server's key was changed on purpose, forget the key Orvlet stored for this host and connect again."
          : problem.conflict
            ? ` If the server's key was changed on purpose, remove the old key yourself (ssh-keygen -R '${name}'); Orvlet never edits that file.`
            : "";
      return `WARNING: the host key of ${name} has changed. It now presents ${problem.keyType} ${problem.fingerprint}. Someone could be intercepting the connection (man-in-the-middle attack), or the key was replaced. Orvlet refused to connect.${where}${remedy}`;
    }
  }
}

export function formatSshHostKeyErrorMessage(problem: SshHostKeyProblem): string {
  return `${describeProblem(problem)}\n${SSH_HOST_KEY_ERROR_MARKER} ${JSON.stringify(problem)}`;
}

/** Finds a host key refusal in an error message; returns the readable text without the marker. */
export function parseSshHostKeyError(
  message: string,
): { problem: SshHostKeyProblem; displayMessage: string } | null {
  const index = message.lastIndexOf(SSH_HOST_KEY_ERROR_MARKER);
  if (index < 0) return null;
  const jsonText = message.slice(index + SSH_HOST_KEY_ERROR_MARKER.length).trim().split("\n")[0] ?? "";
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const parsed = problemSchema.safeParse(raw);
  if (!parsed.success) return null;
  return { problem: parsed.data, displayMessage: message.slice(0, index).trim() };
}

/** Removes the marker line from any message that has one (for display and logs). */
export function stripSshHostKeyErrorMarker(message: string): string {
  return parseSshHostKeyError(message)?.displayMessage ?? message;
}
