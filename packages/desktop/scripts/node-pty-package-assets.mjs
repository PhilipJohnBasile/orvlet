import { constants } from "node:fs";
import { access, lstat, open, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

export function resolvePackagedNodePtyPrebuildPath({ resourcesDir, platformKey }) {
  return resolve(
    resourcesDir,
    "app.asar.unpacked",
    "node_modules",
    "node-pty",
    "prebuilds",
    platformKey,
    "pty.node",
  );
}

// ASAR repacking can restore the dependency's 0644 mode. Touch only the helper
// in the staging tree, before signing. All later checks must be read-only.
export async function checkPackagedNodePty({ resourcesDir, platformKey, prepare = false }) {
  if (!/^[a-z0-9]+-[a-z0-9_]+$/u.test(platformKey)) throw new Error("Invalid node-pty target");
  const binary = resolvePackagedNodePtyPrebuildPath({ resourcesDir, platformKey });
  const directory = dirname(binary);
  const root = await realpath(resourcesDir);
  if (await realpath(directory) !== join(root, relative(resourcesDir, directory))) {
    throw new Error("Packaged node-pty directory must be inside the unpacked application");
  }
  if (!(await lstat(binary)).isFile()) throw new Error(`Invalid packaged node-pty prebuild: ${binary}`);
  if (!platformKey.startsWith("darwin-")) return;
  const path = join(directory, "spawn-helper");
  const helper = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await helper.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid packaged node-pty spawn-helper");
    if (prepare) await helper.chmod(0o755);
    if (((await helper.stat()).mode & 0o7777) !== 0o755) {
      throw new Error("Packaged node-pty spawn-helper must have mode 0755");
    }
    await access(path, constants.X_OK);
  } finally {
    await helper.close();
  }
}
