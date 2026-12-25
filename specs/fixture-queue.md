# Fixture queue

Maintainer tooling (not shipped). Real-app fixtures normally each take one `lane.sh app` slot and wait in line.
The fixture queue lets workers drop requests and lets one runner execute many of them in a single slot.

- Queue root: `FIXTURE_QUEUE_DIR`, or an `orvlet-fixtures-queue` folder in the system's temporary directory. `pending/<id>.json` are requests (claimed by moving to `running/`, so overlapping runners never double-run one), `done/<id>.json` and `done/<id>.log` are results.
- Request: `{ "worktree": abs path, "fixture": path relative to worktree, "env": {…}, "outDir": abs path, "timeoutSec": number, "build": true|false }`.
- `node scripts/run-fixture-queue.mjs submit …` writes a request; `node scripts/run-fixture-queue.mjs run` is the runner, started as `lane.sh app <worker> -- node scripts/run-fixture-queue.mjs run`.
- The runner takes pending requests oldest first, one at a time, until none remain, and then exits. Requests that arrive while it runs are picked up.
- Each fixture runs as `node --import tsx <fixture>` in its worktree with `ORVLET_TEST_OUT_DIR=outDir`; the fixture itself creates a fresh isolated profile and home. A fixture is killed at its timeout.
- Build reuse: before a fixture, the runner computes a stamp per worktree (HEAD plus a hash of `git diff HEAD` and untracked source files). `pnpm build:bootstrap` runs only when the stamp differs from the worktree's `.fixture-queue-build-stamp`, so a batch builds at most once per worktree state. A failed build fails the requests for that worktree without running them.
- The result records exit code, timed-out flag, durations, build reuse, the diagnostics it found in the output folder and the log path. Diagnostics are `main-window-timeout-<n>.png`, `startup-failure.png`/`.json` and `failure.png`, each with its size; a launcher that cannot reach the composer also prints every window's address and visible text to the log. It never contains profile data. Nothing is uploaded and no network call is made.
- Requests older than the runner start are processed regardless of worker; a request whose worktree or fixture is missing fails with a reason.
- A runner killed mid-request leaves it in `running/`; a starting runner that finds no other runner alive moves those back to `pending/`.
- While an exclusive run is waiting (a live `waiting/<worker>.<pid>` file), a runner stops after the request it is running so the exclusive run can take the machine. All runs use the shared runner copy, so an old worktree copy cannot skip that yield.
- A request is not started while an identical request (same worktree, fixture and env) is running; the code under test is the same, so it waits for the next runner. A runner whose remaining requests are all such duplicates exits.
- While a request runs, the runner records every descendant process (with its executable path) every 3 seconds. When the fixture
  ends or times out, any recorded descendant still running the same executable is killed, including apps that left the process
  group or were re-parented, so a fixture cannot leave an app or helper behind. A pid the system reused for another executable
  is never touched.
