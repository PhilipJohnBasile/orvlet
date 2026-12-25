// PATH for programs the Local Host starts on the user's behalf (specs/lsp.md).
import { dirname } from "node:path";

/**
 * Scripts such as `npm` or `typescript-language-server` start with `#!/usr/bin/env node`; a Host
 * launched from the Dock may not have their directory on PATH, so it is put first.
 */
export function withProgramDirectoryOnPath(env: NodeJS.ProcessEnv, program: string): NodeJS.ProcessEnv {
  const directory = dirname(program);
  const current = env.PATH ?? "";
  return current.split(":").includes(directory) ? env : { ...env, PATH: current ? `${directory}:${current}` : directory };
}
