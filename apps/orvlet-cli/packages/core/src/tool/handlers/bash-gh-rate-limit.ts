const GH_RATE_LIMIT_HINT_COOLDOWN_MS = 60_000;
const GH_LOCAL_SUBCOMMANDS = new Set(["auth", "help", "version", "alias", "completion", "config"]);
const GH_INVOCATION_RE = /(?:^|[;&|]|\b(?:then|do)\b)\s*gh\s+([a-z0-9_-]+)/i;
const GH_RATE_LIMIT_RE =
  /API rate limit (?:already )?exceeded|exceeded a secondary rate limit|\bRATE_LIMITED\b/i;
const GH_RATE_LIMIT_HINT =
  "<system-reminder>GitHub returned a rate-limit error (quotas are shared across tools). Inspect reset timestamps via `gh api rate_limit --jq .resources` and wait for the quota window to reset instead of retrying in a tight loop.</system-reminder>";
let nextGhRateLimitHintAt = 0;

export function getGhRateLimitHint(command: string, output: string): string | undefined {
  const match = GH_INVOCATION_RE.exec(command);
  if (!match || GH_LOCAL_SUBCOMMANDS.has(match[1]!.toLowerCase()) || !GH_RATE_LIMIT_RE.test(output)) return undefined;
  const now = Date.now();
  if (now < nextGhRateLimitHintAt) return undefined;
  nextGhRateLimitHintAt = now + GH_RATE_LIMIT_HINT_COOLDOWN_MS;
  return GH_RATE_LIMIT_HINT;
}
