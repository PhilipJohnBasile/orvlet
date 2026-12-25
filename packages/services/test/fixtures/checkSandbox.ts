// A real command sandbox for tests (Seatbelt on macOS, Workspace write, network off), with extra
// writable folders; the default provider would read the user's own sandbox settings.
import type { CheckSandboxProvider } from "../../src/git/verifyCommand.js";

export function testCheckSandbox(extraWritableRoots: string[] = []): CheckSandboxProvider {
  return async () =>
    process.platform === "darwin"
      ? {
          ok: true,
          sandbox: {
            enforcement: "seatbelt",
            mode: "workspace-write",
            network: "off",
            ...(extraWritableRoots.length ? { extraWritableRoots } : {}),
            label: "Workspace write · network off",
          },
        }
      : { ok: false, reason: "Tests run the sandbox on macOS only." };
}
