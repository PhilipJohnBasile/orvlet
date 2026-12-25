# Orvlet Engine resource HUD (parity row 1164)

## Behavior

The Engine Monitor settings page can open an optional compact resource HUD. The HUD floats over content in the current Orvlet window while that window is visible, including while the user works outside Settings. Its visibility is scoped to that app window. The user can close it at any time. Visibility is transient UI state and is not persisted.

The HUD reads the existing Engine monitor through the UI service hook. It never starts, stops, loads, or unloads the Engine. It polls only while open and the owning document is visible, one request at a time, every two seconds. Dismissing it or hiding the window cancels the next poll. A failed read is shown with a user-operated Retry action; errors do not trigger an automatic retry. A stopped or unavailable Engine is reported as such and is never started just to populate the HUD.

## Ownership and measurements

The Orvlet Engine remains the single owner of its measurements. Main and Host continue validating the existing monitor snapshot; the HUD is only a UI projection and does not retain a second metrics cache.

It displays the current generation rate, model name, physical and available system memory, the Engine's reported process footprint, Metal allocations and recommended working set, and macOS thermal state. Metal allocated bytes are labeled as Metal memory, not dedicated VRAM, because these values do not measure a discrete VRAM pool on Apple silicon. Thermal state is the categorical macOS state (Nominal, Fair, Serious or Critical), not a numeric temperature.

GPU utilization comes from the same source as the row 1289 timeline: the monitor snapshot's
`resourceUtilization.gpuPercent` (IORegistry `AGXAccelerator` "Device Utilization %"), which the
engine samples only while it generates. The HUD shows it as "N% (best effort)", system-wide and
not per process; while idle, or when the engine reports no value, it says "Not reported".

Temperature: macOS has no public API that reports degrees for the CPU or GPU.
`ProcessInfo.thermalState` is categorical, and numeric sensor readings need private SMC or
IOHID interfaces that this app does not use. The HUD therefore shows the categorical thermal
state and, for temperature, "Not available on macOS (see thermal state)". It never shows a
number. The UI must never infer GPU utilization from allocated bytes, infer degrees from thermal
state, or present a fit estimate as a live measurement.

The HUD is rendered in a portal on the document body, outside the workspace surface. While the
Settings layer is shown, the workspace surface is transparent and inert, so a HUD rendered inside
it was invisible and unclickable on the Settings page, where its toggle lives.

No prompts, responses, API keys, model paths, or other request content enter the HUD. No new persistence, network requests, telemetry, sensor process, or privilege request is introduced.

## State, errors, and accessibility

The transient open/closed state has one UI owner and is shared only between the Engine settings action and the App-level HUD host. A closing action unmounts the panel and cancels its timer. Poll failures keep the last successful sample visible with an error and an explicit Retry control. Keyboard users can reach and activate Close and Retry, and each measurement has a textual label and value independent of color.

There is no data migration. Existing monitor consumers and their polling cadence are unchanged.


## Committed read ownership

The monitor page and HUD each use one committed UI polling owner over the existing
`IProviderSettingsService.getOrvletEngineMonitor` contract. A read belongs to that owner's service,
visibility, log-follow configuration and lifetime. Unmounting, hiding the document or page, replacing
the service, and changing the log-follow configuration retire the old lifetime before another read
can publish. A delayed success or failure from a retired lifetime cannot change visible measurements,
clear a newer error or change cadence. No request is sent from an abandoned render.

Reads are serialized even across retired lifetimes: a new lifetime waits for the outstanding
transport promise to settle, then reads from its own service. Refresh during an active read is
coalesced into one subsequent read. A failure stops polling until the user presses Retry; a queued
refresh cannot retry a failed read. The service has no cancellation method for this read, so retiring
a lifetime discards its eventual result instead of claiming the underlying transport was cancelled.

HUD Open and Retry create a fresh lifetime; Close invalidates it immediately in the existing
transient HUD state owner. Even a close/reopen batched into one React commit cannot admit an earlier
read into the new HUD. This fence does not change Engine process, cache, model, memory or request
ownership. There is no storage migration, inference request, privilege request or network retry.
Mounted deferred-response controls qualify only these renderer ownership rules; actual native
measurements, Electron, model, offline and remaining full-row criteria retain their own gates.
