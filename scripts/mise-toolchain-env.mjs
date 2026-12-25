import { delimiter, dirname } from "node:path";

/**
 * All subprocesses use the same Node runtime as the starter.
 *
 * `mise run` executes TOML tasks through a shell; if another Node appears in the
 * child shell's PATH ahead of it, pnpm will start package scripts with the wrong runtime,
 * even though the task itself has selected the right version via mise. To pin the whole
 * subprocess chain to the starter Node's directory, without depending on the user's home directory layout.
 */
export function withPinnedNodePath(env, nodeExecutablePath) {
  const nodeDirectory = dirname(nodeExecutablePath);
  const pathKey = "PATH";
  const existingPath = typeof env[pathKey] === "string" ? env[pathKey] : "";
  const pathEntries = existingPath
    .split(delimiter)
    .filter(Boolean)
    .filter((entry) => entry !== nodeDirectory);

  return {
    ...env,
    [pathKey]: [nodeDirectory, ...pathEntries].join(delimiter),
  };
}
