export function createBashProviderDescription(input: {
  defaultTimeoutMs: number;
  embeddedSearchEnabled?: boolean;
  maxTimeoutMs: number;
}): string {
  const avoidCommands = input.embeddedSearchEnabled
    ? "`cat`, `head`, `tail`, `sed`, `awk`, or `echo`"
    : "`find`, `grep`, `cat`, `head`, `tail`, `sed`, `awk`, or `echo`";

  return [
    "Runs a shell command in bash and returns stdout and stderr.",
    "",
    "- The working directory carries forward across calls, while environment variables and shell functions reload from the user's shell snapshot; prefer absolute paths instead of chaining `cd`.",
    "- `ORVLET_SESSION_ID` identifies the active task session for scripts.",
    `- Prefer built-in file and search tools over ${avoidCommands}; fall back to Bash only when the dedicated tools cannot perform the operation or the user asks for a shell command.`,
    `- \`timeout\` is given in milliseconds (default ${input.defaultTimeoutMs}, cap ${input.maxTimeoutMs}).`,
    "- Set `run_in_background: true` to launch a detached task without `&`; Orvlet notifies you when it exits.",
    "",
    "# Git",
    "- Non-interactive shell only: avoid interactive flags like `-i` (`git rebase -i`, `git add -i`).",
    "- Use `gh` for GitHub pull requests, issues, and API calls.",
    "- Only commit or push when explicitly requested, and create a feature branch before modifying the default branch.",
  ].join("\n");
}
