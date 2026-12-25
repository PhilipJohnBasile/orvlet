# Usage from other coding agents (row 3117)

The Usage panel shows tokens and cost from other coding agents installed on this Mac, beside Orvlet's own.

## What is read

Read-only, local, no network. Main reads each agent's own history when the panel opens, when the range
changes and when the user clicks **Rescan** (`packages/shared/src/other-agent-usage-node.ts`, IPC
`OtherAgentUsageScan`). The window sends only a time window.

| Agent | Location (home variable) | Source |
| --- | --- | --- |
| Claude Code | `$CLAUDE_CONFIG_DIR`, else `~/.claude` | `projects/**/*.jsonl` assistant entries: `message.usage`, `message.model`; a streamed message logged twice counts once; `<synthetic>` is skipped |
| Codex | `$CODEX_HOME`, else `~/.codex` | `sessions/**/rollout-*.jsonl`: the model of the latest `turn_context`; the growth of the cumulative `token_count` totals |
| OpenCode | `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode` | `opencode.db` `message` rows of the assistant: `tokens`, `modelID`, `providerID`, `cost` (opened read-only) |
| Pi | `$PI_CODING_AGENT_DIR`, else `~/.pi/agent` | `sessions/**/*.jsonl` messages: `usage`, `model`, `provider`, `cost.total` |

Only token counts, model and provider ids and costs the agent recorded leave the files. Message text,
tool input and output, file paths and prompts are never read into the result. A truncated or foreign
line is skipped. Files not changed since the range began are skipped, and so are entries older than it.
At most 20,000 files per agent and 512 MB per file. An agent that is not installed is reported as not
found; one that cannot be read says so. The scan never writes anywhere.

## What is shown

"Other coding agents on this Mac": a line per agent and model with tokens (input includes cache read
and write tokens, plus output) and cost, and a total. A recorded cost (OpenCode, Pi) is shown as is.
Otherwise the cost is estimated from the user's own Orvlet price for the same model id (`est.`), and a
model without either is marked `unpriced`; the total is then a lower bound (`≥`). Orvlet ships no
prices. Each line also shows the model's cache hit rate (cache-read tokens share of its input tokens;
"no cache" when there is none) and, when the user's price exists, what the cache reads saved against
billing every input token at the full input price (`saved $x`). Neither is invented when the agent's
history or the user's price lacks the numbers.

## Limits

- A connected remote host's histories are not read; the scan runs on this Mac only.
- A Premium-plan split is not shown: the histories do not say which plan or subscription paid for a
  request, and Orvlet does not guess one.
- Codex's `token_count` totals are cumulative per session; usage before the range inside a session
  that continues into it is attributed by timestamp of each event.

Verification: `packages/shared/test/other-agent-usage.row3117.test.ts` (four formats, home variables,
window, pricing) and `tests/fixtures/other-agent-usage-real-app.row3117.mjs`.
