# Session tab drag reference (row 2371)

Dragging a session tab into the composer inserts a `task://<session id>` reference (existing internal
reference scheme, `packages/shared/src/internal-references.ts`) that the agent resolves through
`ReadSessionContext`, giving read access to that session's transcript and attachments. The reference
opens in an adjacent split when clicked.

Built: drag payload MIME, parse/serialize and markdown builder (`packages/ui/src/lib/sessionTabDrag.ts`); the
drag source (a task-list row also sets `application/x-orvlet-session-tab`); the composer drop (`ConversationComposer`
appends the reference, `sessionReferenceDropText`, and refuses a session of another workspace with a notice).
Clicking the reference opens the task through the existing `task://` link handling (`internalReferenceLinks.ts`).
Not built: a tab-strip drag source (task-list rows are the source today) and opening the reference in an adjacent split.
Proof: `tests/session-drag-reference.row2371.electron.mjs` (queued app run).
Workspace identity travels in the payload and must not be merged by path alone.
