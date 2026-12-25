// Optional Tailscale HTTPS for remote control (row 3153, specs/remote-control.md, "Tailscale
// HTTPS"): the listener stays on loopback and the user's own `tailscale serve` publishes it on
// this machine's .ts.net name. No Orvlet-run service and no account beyond the user's tailnet.
// Every command goes through an injected runner so tests never touch a real tailnet.

export interface TailscaleRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type TailscaleRunner = (args: readonly string[]) => Promise<TailscaleRunResult>;

export type TailscaleProbe =
  | { available: true; dnsName: string; httpsUrl: string }
  | { available: false; reason: "absent" | "signed-out" | "failed"; message: string };

const ABSENT_MESSAGE = "Tailscale is not installed on this Mac. Install Tailscale and sign in, then try again.";
const SIGNED_OUT_MESSAGE = "Tailscale is installed but not signed in. Sign in to your tailnet, then try again.";

function dnsNameOf(status: unknown): string | null {
  if (typeof status !== "object" || status === null) return null;
  const record = status as { BackendState?: unknown; Self?: { DNSName?: unknown } };
  if (record.BackendState !== "Running") return null;
  const name = record.Self?.DNSName;
  if (typeof name !== "string") return null;
  const trimmed = name.trim().replace(/\.$/u, "");
  return trimmed.endsWith(".ts.net") ? trimmed : null;
}

/** Reads `tailscale status --json`; refuses (never guesses) when the CLI is absent or signed out. */
export async function probeTailscale(run: TailscaleRunner): Promise<TailscaleProbe> {
  let result: TailscaleRunResult;
  try {
    result = await run(["status", "--json"]);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT") return { available: false, reason: "absent", message: ABSENT_MESSAGE };
    return { available: false, reason: "failed", message: "Tailscale did not answer. Try again." };
  }
  if (result.code !== 0) return { available: false, reason: "signed-out", message: SIGNED_OUT_MESSAGE };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return { available: false, reason: "failed", message: "Tailscale returned an answer Orvlet cannot read." };
  }
  const dnsName = dnsNameOf(parsed);
  if (!dnsName) return { available: false, reason: "signed-out", message: SIGNED_OUT_MESSAGE };
  return { available: true, dnsName, httpsUrl: `https://${dnsName}` };
}

/** Publishes the loopback listener on the machine's .ts.net name (HTTPS 443, background). */
export async function startTailscaleServe(
  run: TailscaleRunner,
  probe: Extract<TailscaleProbe, { available: true }>,
  localHost: string,
): Promise<{ httpsUrl: string }> {
  // The listener speaks HTTPS with its own certificate, so serve must reach it as https+insecure
  // (the hop is this Mac's own loopback; the tailnet side is terminated with Tailscale's certificate).
  const result = await run(["serve", "--bg", "--https=443", `https+insecure://${localHost}`]);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || "Tailscale could not publish the remote control page.");
  }
  return { httpsUrl: probe.httpsUrl };
}

/** Removes exactly the mapping `startTailscaleServe` created (HTTPS 443 on this machine). */
export async function stopTailscaleServe(run: TailscaleRunner): Promise<void> {
  const result = await run(["serve", "--https=443", "off"]);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || "Tailscale could not remove the remote control mapping.");
  }
}

/** Runs the user's own `tailscale` CLI (PATH first, then the macOS app bundle); never a Tailscale service of ours. */
export const runTailscaleCli: TailscaleRunner = async (args) => {
  const { execFile } = await import("node:child_process");
  const attempt = (command: string) =>
    new Promise<TailscaleRunResult>((resolve, reject) => {
      execFile(command, [...args], { timeout: 15_000, windowsHide: true }, (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === "ENOENT") { reject(error); return; }
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      });
    });
  try {
    return await attempt("tailscale");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return attempt("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  }
};
