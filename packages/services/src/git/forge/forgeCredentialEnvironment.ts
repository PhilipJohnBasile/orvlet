import type { ForgeKind } from "@orvlet/shared";

export const FORGE_ENV_VARS: Record<ForgeKind, string[]> = {
  github: ["GITHUB_TOKEN", "GH_TOKEN"],
  gitlab: ["GITLAB_TOKEN"],
  forgejo: ["FORGEJO_TOKEN", "GITEA_TOKEN"],
  gitea: ["GITEA_TOKEN", "FORGEJO_TOKEN"],
  bitbucket: ["BITBUCKET_ACCESS_TOKEN", "BITBUCKET_API_TOKEN"],
  "azure-devops": ["AZURE_DEVOPS_EXT_PAT"],
  gitcafe: ["CAFE_TOKEN"],
  "tanstack-source": ["SRC_TOKEN"],
  "cursor-origin": ["CURSOR_ORIGIN_TOKEN"],
};

/** Auth probes and explicit completion reads cannot inherit a competing credential override. */
export function withoutForgeCredentialOverrides(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of [...Object.values(FORGE_ENV_VARS).flat(), "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "CI_JOB_TOKEN"]) delete env[key];
  return env;
}
