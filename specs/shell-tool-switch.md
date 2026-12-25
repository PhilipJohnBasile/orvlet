# Per-chat Shell tool switch (row 2573)

Extends "Connectors for this task" (`specs/composer-controls.md`, `specs/mcp-chat-controls.md`). The
composer's tool popover (the plug button) gets a **Shell** switch above the MCP server rows.

- Default on. State is per conversation: it is the reserved entry `orvlet:shell` in the task's existing
  turned-off set (`setTaskMcpServerEnabled { server: "orvlet:shell", enabled }`), so it is persisted as a
  session entry, restored on resume, recorded as `TaskMcpServersChanged` and projected into
  `config.disabledMcpServers`. No new command, event or storage. The reserved name is not an MCP server
  and is never listed as one.
- Off: the runtime adds the shell tool (`Bash`) to the step's hidden tools (`taskDisabledMcpToolNames`),
  which are removed before the tool list is sent to the model, so the model is not given it from the next
  model step. Web search, fetch, MCP and every other tool are unchanged. The "only offered tools run" gate
  also refuses a stale call to it.
- Settings, permission rules and other chats are unchanged. Turning the switch on restores the tool.
- The popover count ("N off") includes the Shell switch when it is off.

## Verification

Unit: `apps/orvlet-cli/packages/core/test/shell-tool-switch-row2573.test.ts`. Real app:
`tests/fixtures/shell-switch-real-app.row2573.mjs` compares the tools in the fake model's requests with the
switch on and off.
