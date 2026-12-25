# Terminal-Safe quantization guard (row 3394)

## Gate

Model Library displays honest Terminal-Safe Fidelity badges separate from RAM
fit, warns clearly before binding sub-3-bit quants to autonomous shell
execution, and backs recommendations with a reproducible dense-vs-sub3bit
terminal eval receipt.

## Pure-CPU phase (verified 2026-12-20)

- `packages/ui/src/workbench-council/AutonomousShellQuantGuardBanner.tsx`
  hard-blocks autonomous shell execution for unsafe quantizations
  (<3 bpw or failed gate) and requires explicit interactive confirmation for
  caution checkpoints.
- `TerminalFidelityBadge` (in `WorkbenchCouncilDrawerAndBadges.tsx`) renders
  fidelity tiers separately from RAM fit.
- The banner and badge are mounted in `WorkbenchCouncilDrawer`.
- Verified by re-running `packages/ui/test/council-r12-seat5-ui-wiring.test.tsx`:
  5 tests, 5 pass, 0 fail, including the #3394 hard-block / caution-confirmation
  test and the drawer-mount test.

## GPU phase (open)

The controlled M5 Max dense-vs-sub3bit terminal bake-off has not run; no
eval receipt exists yet. This row stays open until that receipt is produced
in an uncontended GPU window with real model checkpoints.
