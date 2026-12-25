// Listening-URL detection for managed dev servers (specs/project-environments.md, "Dev servers").
import { connect } from "node:net";

// oxlint-disable-next-line no-control-regex -- ANSI escape sequences are control characters by definition.
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
const URL_PATTERN = /\bhttps?:\/\/(\[[0-9a-fA-F:]*\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?(\/[^\s'"<>`)\]]*)?/g;

function isLoopbackOrUnspecifiedHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    /^127(?:\.\d{1,3}){3}$/.test(lower) ||
    lower === "0.0.0.0" ||
    lower === "[::]" ||
    lower === "[::1]"
  );
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/**
 * Returns the first URL on a loopback or unspecified host found in the text, with
 * `0.0.0.0` / `[::]` rewritten to `localhost`. Other hosts (documentation links,
 * LAN addresses) are ignored.
 */
export function extractListeningUrl(text: string): string | null {
  const clean = stripAnsi(text);
  for (const match of clean.matchAll(URL_PATTERN)) {
    const host = match[1] ?? "";
    if (!isLoopbackOrUnspecifiedHost(host)) continue;
    const port = match[2];
    if (port !== undefined) {
      const portNumber = Number(port);
      if (portNumber < 1 || portNumber > 65535) continue;
    }
    const normalizedHost = host === "0.0.0.0" || host === "[::]" ? "localhost" : host;
    const scheme = match[0].toLowerCase().startsWith("https") ? "https" : "http";
    const path = (match[3] ?? "/").replace(/[.,;:]+$/, "");
    return `${scheme}://${normalizedHost}${port ? `:${port}` : ""}${path || "/"}`;
  }
  return null;
}

/** Resolves true when 127.0.0.1:<port> accepts a TCP connection within the timeout. */
export function probeLocalPort(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (result: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}
