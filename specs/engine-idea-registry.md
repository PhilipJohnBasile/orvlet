# Engine idea registry (row 2662)

`docs/engine-idea-registry.json` records engine optimization ideas: the prediction written before
measuring, the evidence class (measured on the same commit, measured across sessions, synthetic fixture,
offline simulation, calibrated model, literature only) and three separate status axes: mechanism (real,
unproven, falsified), performance (win, neutral, loss, unmeasured) and shipping (default-on, opt-in,
retained, dead, not-built). Rules (`packages/shared/src/engine-idea-registry.ts`):
- a dead idea needs a measured performance verdict and at least one evidence line;
- a losing idea cannot be default-on; a falsified mechanism can only be dead or not-built;
- a dead idea leaves `dead` only when the update adds new evidence of an equal or stronger class.
The file is seeded with an earlier engine project's ideas (twelve entries, nine dead). Orvlet specs for engine work cite
it so a measured-dead idea is not repeated. Executed: `tests/engine-idea-registry.row2662.test.ts`.
