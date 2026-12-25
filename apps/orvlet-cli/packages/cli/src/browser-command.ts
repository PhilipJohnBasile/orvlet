// `orvlet browser setup` (specs/browser-host-setup.md, row 3058): the explicit, idempotent fix for a Linux host whose
// Chrome sandbox is blocked or whose libraries or fonts are missing. Installs only when run with the right to.
import { runHostSetup } from "@orvlet/adapters/browser";

export const BROWSER_USAGE = "Usage: orvlet browser setup\n\nLinux only. Installs the AppArmor profile, browser libraries and fonts the managed browser needs.\nSafe to run again. Without root it only reports the changes (run it with sudo).\n";

export async function runBrowserCommand(context: { argv: readonly string[]; stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream }): Promise<number> {
  if (context.argv[0] !== "setup" || context.argv.length !== 1) {
    (context.argv[0] === "--help" ? context.stdout : context.stderr).write(BROWSER_USAGE);
    return context.argv[0] === "--help" ? 0 : 1;
  }
  const report = await runHostSetup({ started: { execPath: process.execPath, ...(process.argv[1] ? { scriptPath: process.argv[1] } : {}) } });
  context.stdout.write(`${report.lines.join("\n")}\n`);
  return report.exitCode;
}
