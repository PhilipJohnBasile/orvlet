import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * The bundled remote server has no `node_modules`, so `node-pty/lib/utils` cannot be resolved there.
 * node-pty's own loader looks for `pty.node` in `build/Release`, `build/Debug` and
 * `prebuilds/<platform>-<arch>`, first beside the parent directory of its code and then beside the
 * code itself; for a single-file bundle that is the bundle's directory. The macOS spawn helper
 * lives next to the native module that loader finds. Returns that helper path, or null.
 */
export function findNodePtySpawnHelperBeside(
  codeDirectory: string,
  platform: string = process.platform,
  arch: string = process.arch,
): string | null {
  for (const directory of ["build/Release", "build/Debug", `prebuilds/${platform}-${arch}`]) {
    for (const relative of ["..", "."]) {
      const nativeDirectory = resolve(codeDirectory, relative, directory);
      if (existsSync(join(nativeDirectory, "pty.node"))) return join(nativeDirectory, "spawn-helper");
    }
  }
  return null;
}
