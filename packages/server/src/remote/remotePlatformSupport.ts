import type { RemoteEnvironment } from "@orvlet/server/remote/backend.js";

export function assertSupportedRemoteEnvironment(env: RemoteEnvironment): void {
  if (env.platform === "win32") {
    // One capability check for deploy and connect (including skipDeploy): the remote backend and its
    // start command need a POSIX shell, so Windows remote hosts are not supported.
    throw new Error("Remote workspaces need a POSIX host (Linux or Apple Silicon macOS); Windows remote hosts are not supported.");
  }
  if (env.platform === "darwin" && env.arch !== "arm64") {
    throw new Error(`Unsupported macOS remote host architecture: ${env.arch} (Apple Silicon arm64 macOS only; Intel Macs are not supported).`);
  }
}
