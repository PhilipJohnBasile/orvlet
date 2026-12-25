# Weight-Space Programming: WRITE harness (row 3014)

## Goal

Given a game's rules and a fixed architecture, generate all network weights as a Python kernel without data, loss,
gradients, a training loop or environment rollouts, then evaluate the generated network. The 1.5M-parameter Go case
also records a 0–50 forward-pass budget and score curve.

## Design

* **Games.** Three self-contained MinAtar-style games on a 10x10 grid: Breakout (3 actions), Seaquest (6 actions),
  Asterix (5 actions). Each observation is four binary planes: the object planes plus the previous player/ball
  position, flattened to 400 inputs. Episode cap 1000 steps, three lives.
* **Architecture.** A fixed ReLU MLP `400 -> 64 -> 64 -> actions` (30,019 / 30,214 / 30,149 parameters).
* **Programs.** `weight_space/programs.py` encodes a policy as named layer-1 features, layer-2 threshold gates and
  output action scores. The programs are written from the rule text; they read no data and run no episode.
* **WRITE.** `weight_space/write.py` compiles the program, emits a standalone `kernel_<game>.py` that constructs
  every weight array, records the architecture, parameter count, kernel SHA-256 and write time, and AST-scans the
  kernel. The generator process must not import `weight_space.games`; the manifest records that check.
* **Evaluation.** `weight_space/evaluate.py` loads the kernel in a separate step and runs 100 episodes. The PPO
  comparison arm (`weight_space/ppo.py`) uses the same policy architecture with a separate critic, GAE and clipped
  PPO, trained for 1,000,000 environment steps per game.

## Executed

```
cd packages/experiments/weight-space
python3 -m unittest discover -s tests -v
python3 scripts/run_write_eval.py --out results/three-games --episodes 100 --seed 1000
python3 scripts/train_ppo.py --steps 1000000 --seed 7 --episodes 100 --out scratch/ppo-1m
python3 scripts/train_ppo.py --games seaquest --steps 1000000 --seed 7 --episodes 100 --out scratch/ppo-seaquest-new
```

Results (mean over 100 episodes, seeds 1000–1099):

| Game | WRITE | PPO (1M steps) | Ratio | Params | Write time |
|---|---|---|---|---|---|
| Breakout | 22.38 | 15.54 | 1.44x | 30,019 | 0.010 s |
| Seaquest | 368.82 | 205.60 | 1.79x | 30,214 | 0.108 s |
| Asterix | 27.35 | 17.47 | 1.57x | 30,149 | 0.008 s |

The Seaquest game was changed after the first all-game PPO run (5 fish, 120 oxygen, a documented MinAtar-style
variant), so its baseline was retrained with the second command.

## Go

`weight_space/go_rules.py`, `go_policy.py`, `go_sandbox.py` and `write_go.py` implement the 9x9 board, the
`243 -> 512 x 6 -> 82` network (1,480,274 parameters), the budgeted Python sandbox and the kernel emitter.

```
python3 scripts/run_go_budget.py --out results/go --budget 50 --batch 128
```

| Forward passes | 0 | 1 | 2 | 5 | 10 | 25 | 50 |
|---|---|---|---|---|---|---|---|
| Win rate vs greedy | 0.500 | 0.500 | 0.500 | 0.500 | 0.500 | 1.000 | 1.000 |

Held-out 256 games (seed 9000): 0.500 at 0 passes, 1.000 at 50. The full per-pass records are in
`docs/parity-workstreams/receipts/w117-20261030/3014/go/go_budget.json`.

## Not run

* Wisp code/FIM synthesis: write the 100.7M/108.2M MTP architecture's weights from an architecture/behavior spec
  and evaluate with the local tokenizer. The owner marked this as time-permitting; it is not part of the row's
  acceptance text.

## Verification

The proof is the generated kernel files, their manifests, and the per-episode JSON in
`docs/parity-workstreams/receipts/w117-20261030/3014/three-games/`. The unit tests check that the kernel
round-trips to the compiler output and that the AST scan rejects training imports.
