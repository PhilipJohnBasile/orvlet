// `orvlet://ssh/open?host=…&user=…&port=…&folder=…&prompt=…` (specs/orvlet-links.md, "SSH session
// link"). Pure parsing of an untrusted link: it names where to connect and what to type, never a
// credential, key, command or jump host. The user confirms in a sheet first.
import { hasUnsafeDisplayCharacters } from "./server-env-policy.js";
import { isValidSshHostName } from "./sshHostKeyPrompt.js";
import { normalizeSshWorktreeFolder } from "./sshWorktreeFolder.js";

export const ORVLET_SSH_LINK_LIMITS = { host: 255, user: 64, folder: 1_024, prompt: 8_000 } as const;

export interface OrvletSshLink {
  kind: "ssh";
  host: string;
  username?: string;
  port?: number;
  /** Absolute project folder on the host. */
  folder?: string;
  /** Put into the new session's draft; never sent. */
  prompt?: string;
  notices: string[];
}

export type OrvletSshLinkParse = { ok: true; link: OrvletSshLink } | { ok: false; error: string };

const ALLOWED = ["host", "user", "port", "folder", "prompt"] as const;
const USER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/u;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_NEWLINE_TAB = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

export function isOrvletSshLinkRoute(route: string): boolean {
  return route === "ssh" || route === "ssh/open";
}

export function parseOrvletSshLink(url: URL): OrvletSshLinkParse {
  const values = new Map<string, string>();
  for (const [key, value] of url.searchParams) {
    if (!(ALLOWED as readonly string[]).includes(key)) return { ok: false, error: `The link has an unknown field "${key.slice(0, 40)}".` };
    if (values.has(key)) return { ok: false, error: `The link repeats the field "${key}".` };
    values.set(key, value);
  }
  const host = values.get("host")?.trim();
  if (!host) return { ok: false, error: "The link has no host." };
  if (host.length > ORVLET_SSH_LINK_LIMITS.host || CONTROL.test(host) || hasUnsafeDisplayCharacters(host) || !isValidSshHostName(host) || host.startsWith("-")) {
    return { ok: false, error: "The host is not a valid SSH host name." };
  }
  const link: OrvletSshLink = { kind: "ssh", host, notices: [] };
  const user = values.get("user")?.trim();
  if (user) {
    if (!USER_PATTERN.test(user)) return { ok: false, error: "The user name may contain only letters, digits, . _ - and must start with a letter, digit or _." };
    link.username = user;
  }
  const port = values.get("port")?.trim();
  if (port) {
    const number = /^\d{1,5}$/u.test(port) ? Number(port) : 0;
    if (number < 1 || number > 65535) return { ok: false, error: "The port must be a number from 1 to 65535." };
    link.port = number;
  }
  const folderText = values.get("folder")?.trim();
  if (folderText) {
    const folder = CONTROL.test(folderText) || hasUnsafeDisplayCharacters(folderText) ? undefined : normalizeSshWorktreeFolder(folderText);
    if (!folder) return { ok: false, error: "The folder must be an absolute path on the host, such as /home/user/project." };
    link.folder = folder;
  }
  const prompt = values.get("prompt");
  if (prompt !== undefined && prompt.trim()) {
    if (prompt.length > ORVLET_SSH_LINK_LIMITS.prompt) return { ok: false, error: `The prompt is longer than ${ORVLET_SSH_LINK_LIMITS.prompt} characters.` };
    if (CONTROL_EXCEPT_NEWLINE_TAB.test(prompt) || hasUnsafeDisplayCharacters(prompt.replace(/[\n\r\t]/gu, " "))) {
      return { ok: false, error: "The prompt contains control characters or text-direction marks." };
    }
    link.prompt = prompt;
  }
  if (!link.username) link.notices.push("The link names no user; you will enter it in the connection form.");
  link.notices.push("You sign in yourself: the link carries no password or key, and the host key is checked as usual.");
  return { ok: true, link };
}
