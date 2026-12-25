# CLI diagnostic observation module ownership

The development-only debug package reads existing local diagnostics, optional session event
JSONL and the selected SQLite observation through its existing source loaders. Its public
listTraces and inspectTrace functions retain that loading sequence, default limit and source
availability projection. This specification concerns that diagnostic viewer; the desktop
DAP workbench and agent Debug tool keep their separate owners and specifications.

Adjacent projection modules receive the same already-loaded observation. Trace/project
summaries, timelines, span correlation, context/usage snapshots, cache reports and developer
requests preserve their original bodies, ordering, missing-data warnings, estimates and
source limitations. Pure value helpers retain the same field checks, previews and formatting.
They hold no persistent observation, connection, accepted task/session state or listener.

The viewer retains its existing public response types and selected-source behavior. It does
not change agent runtime behavior or write back to the agent database. Existing network
capture ownership and its explicit environment/settings are unchanged by this extraction.
No telemetry, remote catalog, download, authentication or new diagnostic sink is introduced.

The debug package retains its unchanged lint, frontend/server typecheck and build commands.
No analyzer-specific regression suite currently exists; the desktop debugger tests do not
qualify these projections. Actual viewer/API, capture and selected-file runtime checks remain
separate acceptance gates.

## Viewer module ownership

The original App remains the only owner of selected source inputs, trace/detail projection,
view selection, network filter and the existing local preference. Adjacent view modules
render the same component tree, props, labels, DOM and control callbacks. Original observation
and capture hooks retain their state, subscriptions, guards, timers and cleanup and remain
called at the same points; Gantt refs, selection, fullscreen and cleanup stay with its single
component. Existing fetch and explicit Copy actions are unchanged and gain no new caller.
Shared view types, label tables and formatting projections hold no accepted runtime state.
This is a structural extraction with no settings reset, security/permission change or claimed
translation of historical interface text. Actual viewer/network/clipboard actions remain
unrun until separately admitted; lint/typecheck/build remain the existing verification gates.
