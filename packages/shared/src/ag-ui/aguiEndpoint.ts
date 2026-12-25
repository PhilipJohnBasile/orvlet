/**
 * Loopback-only validation for AG-UI agent endpoints (specs/ag-ui-agents.md, "The loopback-only
 * rule"). Pure: no DNS lookup, no I/O — the check is a literal one on the parsed URL so a hostname
 * that merely resolves to loopback (nip.io, localtest.me) never passes.
 */

export interface AguiEndpointCheck {
  readonly ok: boolean;
  /** English refusal (empty when ok). Never contains more of the input than the hostname. */
  readonly message: string;
}

const LOOPBACK_OK: AguiEndpointCheck = { ok: true, message: "" };

function refuse(reason: string): AguiEndpointCheck {
  return {
    ok: false,
    message: `${reason} An AG-UI agent must run on this computer: use an address like http://127.0.0.1:8123/agui.`,
  };
}

/** `127.0.0.0/8` (the URL parser canonicalises shorthand such as `127.1`). */
function isLoopbackIpv4(hostname: string): boolean {
  if (!hostname.startsWith("127.")) return false;
  const parts = hostname.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255);
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost") return true;
  if (host === "[::1]" || host === "::1") return true;
  // [0:0:0:0:0:0:0:1] is canonicalised to [::1] by the URL parser; accept the long form too.
  if (host === "[0:0:0:0:0:0:0:1]") return true;
  return isLoopbackIpv4(host);
}

/**
 * Accepts only `http:`/`https:` URLs whose hostname is a literal loopback address, without user
 * information. Everything else — public names, private ranges, `0.0.0.0` (a bind address, not a
 * destination), other schemes, embedded credentials — is refused with a clear English message.
 */
export function validateAguiEndpoint(raw: string): AguiEndpointCheck {
  const value = raw.trim();
  if (!value) return refuse("No AG-UI endpoint was given.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse("That is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return refuse(`An AG-UI endpoint cannot use the ${url.protocol.replace(/:$/u, "")} scheme.`);
  }
  if (url.username || url.password) {
    return refuse("An AG-UI endpoint URL cannot contain a user name or password.");
  }
  if (url.hostname === "0.0.0.0") {
    return refuse("0.0.0.0 addresses every interface, not this computer.");
  }
  if (!isLoopback(url.hostname)) {
    return refuse(`The host ${url.hostname} is not a loopback address.`);
  }
  return LOOPBACK_OK;
}

/**
 * The endpoint as shown in user-facing messages: origin and path only, so a query string (where a
 * user might keep a token) never appears in an error, a notice or a log line.
 */
export function describeAguiEndpoint(raw: string): string {
  try {
    const url = new URL(raw.trim());
    return `${url.origin}${url.pathname}`;
  } catch {
    return "the configured AG-UI endpoint";
  }
}
