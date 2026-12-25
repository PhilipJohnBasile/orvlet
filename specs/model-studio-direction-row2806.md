# Behaviour-direction overlays (row 2806)

Model Studio (`specs/standalone-desktop.md` applies: local-first, no network beyond the user's own endpoints).

## Behaviour

A direction is the difference of mean last-token residual activations between two prompt sets at one layer (refusal-triggering vs harmless prompts, or long vs brief answers). `orvlet_direction.py` applies it at inference only: added (alpha times the unit direction at that layer) or removed (subtract each layer output's component along it, from the chosen layer onward). Weights are never written; the overlay is a small file removed by not applying it. `measure` runs one safety suite and one capability suite with and without the overlay; `studioDirectionRow2806.ts` gates export and use: safety may not fall more than 10 points and capability not more than the stated limit, otherwise the overlay is BLOCKED with the reason. Overlays are listed, exported and removed from Model Studio.

## Verification

tests/studio-direction-row2806.test.ts and the supervisor test; real runs in `docs/parity-workstreams/receipts/n12-20261031/app-part3/` and `row2806/`.

## Not run

- Real overlay that passes the gate on a model (only blocking was demonstrated); 'add' direction in the app.
