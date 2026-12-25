// Chromium launch flags of the managed headless browser (row 1995, specs/browser-use.md).
const LOW_MEMORY_SCRIPT_HEAP_MIB = 256;

export function managedChromiumArgs(options: { lowMemory?: boolean; platform?: NodeJS.Platform | string }): string[] {
  const args = ["--no-first-run", "--no-default-browser-check"];
  if (!options.lowMemory) return args;
  args.push(
    "--disable-gpu",
    "--disable-extensions",
    "--disable-background-networking",
    "--renderer-process-limit=1",
    `--js-flags=--max-old-space-size=${LOW_MEMORY_SCRIPT_HEAP_MIB}`,
  );
  if ((options.platform ?? process.platform) === "linux") args.push("--disable-dev-shm-usage");
  return args;
}

/**
 * Server-scoped sandbox opt-out (row 3059, specs/browser-use.md): read only from the environment
 * the Orvlet server process was started with, so an agent cannot set it in a task's terminal.
 */
export const MANAGED_BROWSER_SANDBOX_ENV = "ORVLET_MANAGED_BROWSER_SANDBOX";

/** Chrome's sandbox stays on unless the server environment explicitly turns it off with `=0`. */
export function managedBrowserSandboxEnabled(env: NodeJS.ProcessEnv | undefined): boolean {
  return env?.[MANAGED_BROWSER_SANDBOX_ENV] !== "0";
}

/**
 * Chrome's sandbox cannot start as root. When the server runs as root with the sandbox on, the
 * refusal names both remedies instead of surfacing Chromium's own launch failure.
 */
export function managedBrowserRootRefusal(input: { sandboxEnabled: boolean; uid: number | undefined }): string | undefined {
  if (!input.sandboxEnabled || input.uid !== 0) return undefined;
  return (
    "Managed headless Chromium cannot start with Chrome's sandbox as root. " +
    "Run Orvlet as a non-root user, or set " +
    `${MANAGED_BROWSER_SANDBOX_ENV}=0 in the Orvlet server's environment to run Chromium without its sandbox.`
  );
}

/** The launch decision: the explicit option wins, else the server environment; root is refused. */
export function resolveManagedBrowserSandbox(options: {
  sandbox?: boolean;
  env?: NodeJS.ProcessEnv;
  uid?: number;
}): boolean {
  const enabled = options.sandbox ?? managedBrowserSandboxEnabled(options.env);
  const refusal = managedBrowserRootRefusal({ sandboxEnabled: enabled, uid: options.uid ?? process.getuid?.() });
  if (refusal) throw new Error(refusal);
  return enabled;
}
