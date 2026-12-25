# Resource Manager Orvlet Engine row

## Behavior and ownership

The production Resource Manager reports the running Orvlet Engine as a process in the expanded
Base services group on both CPU and Memory tabs. Main owns the Engine process reference and reads
its last reported process footprint. One Host samples that PID from the process table it already
reads. Main merges the Host sample and uses the larger of resident memory and the Engine-reported
footprint. The Resource Manager renderer requests snapshots through its isolated preload bridge;
it does not own sampling state or access Host internals.

When the Engine is stopped or its PID is absent from the Host sample, the row is absent. When no
footprint is available, the row keeps the Host's resident-memory sample. Third-party runtimes remain
excluded because they are processes owned by other apps. This behavior does not claim a device-wide
GPU utilization measurement; the row reports the Engine's CPU sample and process memory footprint.

## Acceptance

1. In a disposable real Electron profile, start the native Orvlet Engine through the app's normal
   control surface and open Help → Resource Manager.
2. Observe the real window on CPU. Confirm that Base services contains `Orvlet Engine`, a PID,
   and the Host-sampled CPU value.
3. Select Memory in that same window. Confirm that the same process row appears and reports the
   Engine footprint when it exceeds resident memory, otherwise resident memory.
4. Stop the Engine through its normal control surface and confirm the next real snapshot removes the
   row. Close the window and confirm sampling stops.
5. Preserve a receipt with the build identity, native Engine identity, snapshots, rendered
   assertions, and screenshot. Do not substitute a fixture, a helper-only test, or a DOM render for
   the real-window observation.

A rendered UI test with a deterministic snapshot is useful source coverage, but it cannot satisfy
this Electron acceptance gate or qualify this row as Have on its own.
