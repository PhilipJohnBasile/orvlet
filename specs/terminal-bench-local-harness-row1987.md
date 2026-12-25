# Terminal-Bench 2.1 local harness (row 1987)

Status: **PARTIAL** (2026-11-12). The Orvlet agent arm now runs end-to-end: a smoke trial completed with
the pinned CLI bundle against a keyless local model through the Harbor adapter, and the 89-task sweep is
running (first pass degraded 73 trials after the colima data disk filled; those tasks are re-running after
a prune — see 2026-11-12 section).

## Harness

- Dataset: `harborframework/terminal-bench-2.1` at HF revision `3e235dff6880252a587fa479c09bcb1e16edf2eb`
  (upstream `harbor-framework/terminal-bench-2-1` `7131e43`), 89 tasks, Apache-2.0, public and
  ungated. Cloned anonymously with `git clone --depth 1`; Harbor reads it with
  `--registry-path <clone>/registry.json` and task paths relative to the clone root.
- Harness: `harbor 0.25.0` in a venv, Docker server 29.5.2 from colima 0.10.3 (vz profile, guest
  disk on the external drive), Compose v5.6.1 CLI plugin. No registry account is used.
- A trial records in `<jobs>/<timestamp>/result.json`: `n_total_trials`, per-eval `metrics[].mean`,
  `reward_stats`, `exception_stats`, token counts and `cost_usd`. Trials run one task image per
  trial; nothing is uploaded unless `harbor upload` is called.

## Orvlet agent gap

Harbor agents are selected with `--agent` (built-in names or `module.path:ClassName`), and no Orvlet
adapter exists. The released Orvlet CLI bundle starts on Linux but cannot attach a provider key in a
Linux container: providers resolve credentials through the desktop OS credential store, and an
inline `apiKey`, a custom `Authorization` header or a `credentialSource` command helper all end in
`Required provider request authentication is unavailable` or `Secure provider credential storage is
unavailable`. The local engine endpoint itself is reachable from a container through the colima
gateway (`192.168.5.2:<port>`), so the gap is the credential path and the adapter, not networking.

A future run needs: a Harbor `BaseAgent` adapter that installs the Orvlet CLI and starts
`orvlet exec` (or `orvlet acp`) with the task instruction, plus a headless provider-credential path
that does not require the macOS Keychain (for example the encrypted-file store wired into provider
credentials), or a released Linux agent build that has it.

## Executed

- `harbor dataset list --registry-path …/registry.json --legacy` → `terminal-bench-2.1 2.1.0 89 tasks`.
- `harbor run --registry-path …/registry.json -d terminal-bench-2.1@2.1.0 -a oracle -l 1 -o …/jobs --yes`
  → 1 trial, reward 1.0, 0 exceptions, 1m55s, `cost_usd: null` (job `6bb93f48-…`).
- Container→engine reachability: `curl http://192.168.5.2:<engine-port>/v1/models` from a
  `node:24-bookworm` container returned `library/w22/_root`.

## Not run

- The 89-task sweep.
- Any Orvlet agent trial (blocked above).
- Any app or engine build (internal disk ~9 GB free) and any publication.

## Orvlet agent adapter (2026-11-09)

`tests/terminal-bench/orvlet_agent.py` is a Harbor 0.25 installed agent (`--agent-import-path orvlet_agent:OrvletAgent`, run
from `tests/terminal-bench`). It uploads the pinned `orvlet.cjs` CLI bundle (`ORVLET_TB_CLI_BUNDLE`) into the task container,
installs Node 22 when missing, writes a provider config with ONE keyless `local-openai-compatible` endpoint
(`ORVLET_TB_ENDPOINT`, reached through the colima gateway) and runs `orvlet exec --json "<instruction>"`. Because the endpoint is a
keyless local server, no credential header is sent and the macOS credential store is not needed (the earlier credential failures
were for keyed providers). Tokens come from the JSON event stream into the trial's context; Harbor records trials, pass rate and
cost. Status: imports and compiles in the pinned Harbor venv (`/Volumes/ExternalModels/bench/tb21/venv`); not yet run in a container
(colima is started only inside a `lane.sh app` job). Assumptions to verify in the first trial: the `orvlet exec` working
directory is the task's, the JSON events carry `usage`, and a keyless endpoint needs no extra flag.

## Orvlet agent trials (2026-11-12)

The adapter has now run real containerized trials against `llama-server` serving Qwen3-8B-Q8_0
(`--host 0.0.0.0 --port 8099`, reached as `http://192.168.5.2:8099/v1` through the colima gateway).
Bring-up fixes, each verified by a subsequent run:

- Compose CLI plugin reinstalled (Docker Compose 5.7.1); without it every trial died at
  `docker compose up` with `unknown flag: --project-name`.
- System dependencies install through the image's own package manager — Harbor's
  `ensure_system_dependencies` allow-list rejects `ca-certificates`/`xz-utils`.
- The adapter uploads the pinned `provider/orvlet-builtin.json` beside the bundle
  (`/opt/orvlet/provider/`); without it the CLI refuses to start (`not positioned CLI ...`).
- Node pinned to 22.23.5: the CLI bundle needs `node:sqlite`, unflagged only since 22.13.
- `--ae` does not populate the host-side agent process, so `ORVLET_TB_ENDPOINT`/`ORVLET_TB_CLI_BUNDLE`
  must also be exported in the `harbor run` environment.
- `orvlet exec` defaults to build mode, which denies every approval — in the throwaway task container
  no tool-driven task can pass. The adapter selects the permission mode via `ORVLET_TB_EXEC_MODE`
  (sweeps use `yolo`; build mode is the comparison configuration).

Smoke run `smoke6` (receipt `docs/parity-workstreams/receipts/row1987-20261112-coord/smoke-receipt.json`):
trial completed with 8 model requests, 92,157 input / 9,826 output tokens, verifier scored the trial.
Sweep A (build mode) confirmed build mode cannot complete tool tasks (3 trials, all 0.0 with approvals
denied) and was stopped. Sweep B (yolo, full 89 tasks): the first 16 trials returned real agent results
(0.0 rewards — the model fails the tasks; the harness records it), then the colima default-profile data
disk filled (69G/69G at `/var/lib/docker`) and 73 trials failed as Docker-compose infrastructure
exceptions, not agent failures. After `docker image prune -a` the 73 tasks re-run as sweep C with a disk
guard (prunes at >85% every 4 min); results merge with sweep B's 16 scored trials.

Operational pins for re-runs: run harbor from the dataset clone root (`$TB21_ROOT/terminal-bench-2.1`;
task paths resolve relative to it) with `PYTHONPATH="$PWD/tests/terminal-bench"` (the module dir itself, NOT
`.../tests` — the venv python only honors it when it names the directory containing `orvlet_agent.py`);
export `DOCKER_HOST="unix://$HOME/.colima/default/docker.sock"` in the launching shell (harbor otherwise targets the
absent Docker Desktop socket and every trial dies before container start);
`--agent-import-path orvlet_agent:OrvletAgent` (deprecated alias `--agent` also works); `-o` is the jobs dir,
`--job-name` names the run, `-n` is n-concurrent trials; task selection with repeated `-i <task>`.
Colima default profile (4 cpu / 6 GiB) with the compose plugin on the host CLI; keep ~20 GB free
in the docker data disk (task images are large); pass env both in the harbor process and via `--ae`.
If containers lose the route to the host inference server while `llama-server` is healthy on the Mac,
colima's usernet gateway is dead — verify from inside a container (`curl 192.168.5.2:8099`) and `colima restart`
when it hangs; suspended trial agents (`STAT` shows `T`) need `kill -CONT` or the trial restarts — the
compare-build job hit this and was redone as compare-build2 with restart-on-stop.

## Build-vs-yolo comparison (2026-11-12)

Same host, same Qwen3-8B-Q8_0 endpoint, six shared smoke tasks, 1200 s budget
(receipt `docs/parity-workstreams/receipts/row1987-20261112-coord/build-vs-yolo-comparison.json`).
Restricted build mode (`network_mode=none` plus `--allow-degraded-events` with `allow-package-restrictions`,
the 2026-11-09 restricted-probe recipe): 6/6 verifier-scored (2 completed, 4 scored after hitting the wall),
0 passed. Yolo arms on the same tasks: 9 trials, 3 scored, 0 passed. A prior restricted sweep of the same six
tasks reproduced identical outcomes. Conclusion recorded honestly: at this model and budget the restricted
configuration is not measurably weaker — capability, not network, is the binding constraint — so the row's
remaining clause (terminal-bench passes under the enforced configuration on a real sweep) needs either a
stronger host model or heavy trial repetition, not a harness change.
