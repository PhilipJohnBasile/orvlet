// Git remote addresses as comparable keys (specs/shortcuts-and-spotlight.md, "New task by Git remote"). Pure.
// Two addresses of the same repository (`git@github.com:acme/widgets.git`, `https://github.com/acme/widgets`,
// `ssh://git@github.com:22/acme/widgets.git`) share one key, `host/owner/repo`, lowercase. A key carries no
// user name, password, token or port, so it can be shown, sent between processes and logged.

const MAX_ADDRESS_CHARS = 2048;
const URL_SCHEMES = new Set(["https:", "http:", "ssh:", "git:", "git+ssh:", "ssh+git:"]);
// oxlint-disable-next-line no-control-regex -- control characters are refused, not matched for display.
const CONTROL = /[\u0000-\u001f\u007f]/u;

function keyOf(host: string, path: string): string | null {
  const cleanHost = host.trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/u.test(cleanHost)) return null;
  const segments = path
    .replace(/\\/gu, "/")
    .split("/")
    .filter((segment) => segment.length > 0);
  if (segments.length < 2 || segments.some((segment) => segment === "." || segment === "..")) return null;
  const last = segments.at(-1)!;
  segments[segments.length - 1] = last.replace(/\.git$/iu, "");
  if (segments.at(-1) === "") return null;
  const joined = segments.join("/").toLowerCase();
  return /^[a-z0-9._~%+@-]+(\/[a-z0-9._~%+@-]+)+$/u.test(joined) ? `${cleanHost}/${joined}` : null;
}

/** `host/owner/repo` for a Git remote address, or null when it is not a network Git address. */
export function normalizeGitRemoteOrigin(address: string): string | null {
  const text = address.trim();
  if (!text || text.length > MAX_ADDRESS_CHARS || CONTROL.test(text)) return null;
  if (text.includes("://")) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (!URL_SCHEMES.has(url.protocol) || !url.hostname) return null;
    return keyOf(url.hostname, decodeURIComponent(url.pathname));
  }
  // scp-like: [user@]host:owner/repo.git (a path with a colon before any slash)
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/u.exec(text);
  if (!scp) return null;
  return keyOf(scp[1]!, scp[2]!);
}

/** One configured remote of a repository, by its normalized key. */
export interface GitRemoteOrigin {
  remote: string;
  origin: string;
}
