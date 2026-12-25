import { execGitFile, gitDiscoveryEnvironment, resolveHardenedGitBinary } from "@orvlet/shared/node/hardened-git";
import { DEFAULT_GIT_DISCOVERY_TIMEOUT_MS, getGitCommandEnv } from "../config.js";

export interface GitEnvironmentProvider {
  resolveGitBinary(): Promise<string | null>;
  createCommandEnv(): NodeJS.ProcessEnv;
}

async function canExecuteGitCandidate(candidate: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const result = await execGitFile(candidate, ["--version"], {
    cwd: "/",
    env: gitDiscoveryEnvironment(env),
    timeoutMs: DEFAULT_GIT_DISCOVERY_TIMEOUT_MS,
    maxOutputBytes: 4096,
  });
  return result.exitCode === 0;
}

export function createGitEnvironmentProvider(): GitEnvironmentProvider {
  let cachedGitBinaryPromise: Promise<string | null> | null = null;

  return {
    async resolveGitBinary(): Promise<string | null> {
      if (cachedGitBinaryPromise) {
        return await cachedGitBinaryPromise;
      }

      const env = getGitCommandEnv();
      // The Git binary does not change during a session: cache the first result so each Git RPC
      // does not run `git --version` again. Only an absolute Git is used (specs/git-hardening.md):
      // ORVLET_GIT_BINARY when absolute, else the first `git` on an absolute PATH entry.
      cachedGitBinaryPromise = (async () => {
        const candidate = await resolveHardenedGitBinary();
        return candidate && (await canExecuteGitCandidate(candidate, env)) ? candidate : null;
      })();

      return await cachedGitBinaryPromise;
    },

    createCommandEnv(): NodeJS.ProcessEnv {
      return getGitCommandEnv();
    },
  };
}
