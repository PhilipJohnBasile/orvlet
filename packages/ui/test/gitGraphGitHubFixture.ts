import { join } from "node:path";
import { createForgeService } from "../../services/src/git/forge/forgeService.js";
import { createGitHubService } from "../../services/src/git/githubService.js";

/** The account probe and the GitHub operations must both use the isolated test executable. */
export function gitGraphGitHubFixture(bin: string, data: string) {
  const env = () => ({ PATH: `${bin}:/usr/bin:/bin`, ORVLET_GH_BINARY: join(bin, "gh"), FAKE_GH_DIR: data });
  const githubService = createGitHubService({ env });
  return { githubService, forgeService: createForgeService({ githubService, env }) };
}
