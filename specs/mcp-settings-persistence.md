# MCP settings persistence acknowledgment

MCP settings mutations must complete the existing Host/platform persistence call
before the renderer shows an added, edited, deleted or enabled server. A rejected
write or unavailable persistence route leaves the previous projection intact and
returns an error to the caller. Settings displays that error and keeps its editor
open; it does not request connection after a failed enable.

The renderer admits one settings mutation at a time, refusing overlapping clicks
instead of creating a second work queue. It captures the current canonical workspace
identity and persistence service before awaiting. A successful write for a former
workspace cannot update the newly selected workspace's store. Remote identities
without their service cannot fall back to the local platform route. The existing
Host remains the sole configuration owner; these guards only protect its UI projection.

Legacy add/update/delete/preload wrappers return the persistence promise. Preload
merge publishes each successfully persisted entry separately; a later failure does
not falsely report the rest as installed. No launch, permission or project-approval
semantics change. Targeted tests must cover rejected/unavailable writes, delayed
successful deletion, duplicate clicks and a switch between equal paths on different
Hosts while a write is pending.

Explicit `enabled: false` (and legacy `enable: false`) also remains disabled in the acknowledged renderer
projection. Pending delete confirmations and post-save UI effects recheck the
component's workspace/service owner; changing the selected Host cannot apply an
old confirmation or close a newly opened editor.

Verification (27 September 2026): five store regression groups pass, plus ten
related MCP projection/approval tests (15 total). Scoped UI typecheck and scoped
lint pass. These tests use controlled persistence ports; actual Settings failure
presentation is a separate source Electron gate, to be exercised with the skill
MCP dependency acceptance. No new ledger Have is awarded for this repair.

Modern and legacy enabled flags use the Host migration rule: either explicit false
keeps the renderer disabled when both spellings are present. New form saves use
`enabled`; tests cover both fields and conflicting values.

Source Electron acceptance (27 September 2026) passed four groups through the
actual Settings controls and normal Host persistence route. A disposable config
directory made read-only forced real EACCES errors for enable, edit and delete:
each retained disk bytes and the prior server state, edit/delete retained the
editor, and no server process started. Restoring directory permissions followed
by an explicit Save persisted the edit while retaining disabled state. The test
waits for each error toast to disappear before attempting the next mutation.

Reproduce with `node --import tsx scripts/verify-mcp-settings-persistence-ui.mjs`
after a desktop source build. Receipt:
`$TMPDIR/orvlet-acp-test-ttpEXM/receipt.json`.
The checkpoint desktop build and changed architecture check passed. This is
isolated source-app acceptance, not a signed-package or live SSH qualification.

## Adapter module ownership

MCP connection pool entries, lease references, revalidation, idle timers and close ordering remain
owned by the existing pool. Adjacent type and key modules only define its existing contracts and
compute the same configuration/isolation key; they hold no connection or accepted lease state.
The existing pool module preserves its public type exports. This structural split changes no
workspace identity, offline refusal, transport, telemetry or persistence admission behavior.

## Adapter method ownership

The existing factories still return the same concrete NodeMcpAdapter through McpPort. Its original
fields and constructor remain one instance-owned implementation; adjacent abstract method groups
inherit on that instance and cannot create independent adapters. Typed internal forward declarations
preserve cross-group calls without casts, a new public port or copied mutable state.

All original method bodies retain their this-calls, generation fences, shared connecting promises,
transport/process cleanup, OAuth credentials, elicitation admission, deadlines and stale-result
checks. Internal protected access only supports these method groups. Field initialization order
and constructor statements remain unchanged. No new connection owner, queue, cancellation path,
retry, credential probe, shell policy or workspace-identity rule is added. Original factory,
telemetry, pooling and sign-out exports remain unchanged.

The public MCP facade also retains `mcpWorkspaceRoot`, re-exported from its existing pure
workspace-key helper. Moving that helper does not change the public binding or its workspace
identity calculation.
