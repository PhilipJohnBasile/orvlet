/** English strings for the agent runtime crash-loop stop (specs/process-lifecycle.md). */
const agentRuntimeMessages: Record<string, string> = {
  "agentRuntime.startBlocked.title": "The agent can't start",
  "agentRuntime.startBlocked.message.one":
    "It stopped again during startup, so Orvlet stopped restarting it.",
  "agentRuntime.startBlocked.message.other":
    "It stopped during startup {count} times in a row, so Orvlet stopped restarting it.",
  "agentRuntime.startBlocked.detail": "Last error: {detail}",
  "agentRuntime.startBlocked.hint":
    "If you just updated or switched Orvlet builds, reinstall Orvlet or rebuild the agent bundle, then try again.",
  "agentRuntime.startBlocked.retry": "Try again",
  "agentRuntime.startBlocked.retrying": "Starting…",
  "agentRuntime.startBlocked.retryFailed": "The agent still can't start: {message}",
};

export default agentRuntimeMessages;
