# Browser verification native authority (row 1444)

Main owns the native guest resource and a process-local HMAC capability authority. The Local
Host remains the single task owner. An evaluate command may include a bounded verificationLabel.
Only the actual boolean result true passes and false fails; other values and command failures
produce honest error receipts. A receipt binds the actual URL, timestamp, workspace identity,
remote session, task, run, browser generation and tab. It never accepts a model-supplied outcome.

Main snapshots guest/document identity before evaluation and checks it after completion. Navigation,
replacement, owner changes and stop invalidate capabilities. Cancelled/stale receipts carry no
reveal token. Reveal is a renderer request through IPlatformService and the existing sender-gated
IPC: the real BrowserWindow ID is authoritative. A valid capability can select/show only its
existing current guest/document, without navigation, claiming, restoring or creating a tab.
Tampering, wrong window/task/run/remote scope, closed guests and process restart fail closed.
The native authority is ephemeral resource capability state, never persisted task state.

Existing visibility callbacks carry agent intent by default. Only this validated human request
emits human-reveal and its verification ID. No screenshot/PiP lifecycle, admission ordering,
input locks, tool approval, resource lease or stop cleanup changes are introduced.

Migration is additive and optional: old evaluate calls/results and platform adapters keep working.
Synthetic authority/manager tests qualify only the tested protocol/resource behavior. Real Electron,
model, GPU, offline and user-focus behavior require separate native acceptance.
