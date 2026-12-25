/**
 * English strings of fail-closed hooks, safe mode, seen-URL fetching, context fitting on a model
 * switch, idle cache compaction and per-agent compaction (specs/hooks.md, specs/safe-mode.md,
 * specs/web-domain-policy.md, specs/model-context-compaction.md).
 */
const runtimeSafetyMessages: Record<string, string> = {
  "settings.hooks.onFailure": "If this hook fails",
  "settings.hooks.onFailure.allow": "Allow the action",
  "settings.hooks.onFailure.block": "Block the action",
  "settings.hooks.onFailure.hint":
    "A hook fails when it cannot start, times out or exits with a status other than 0 or 2. Block denies the tool call, prompt or model switch it guards and names the hook.",
  "settings.hooks.onFailure.projectHint": "Project hooks always allow the action when they fail.",
};

export default runtimeSafetyMessages;
