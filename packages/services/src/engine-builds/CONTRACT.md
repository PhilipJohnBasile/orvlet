# engine-builds contract

`IEngineBuildService` is the only way into the module. Invariants the types do not express (full
behaviour: `specs/agent-built-inference-engines.md`):

- **One owner.** `EngineBuildService` on the Local Host owns every run. It is the only writer of
  `<run storage>/runs/<runId>/`, which lives outside every project and model folder.
- **Frozen inputs.** `frozen-run.json`, candidates, evaluations and sealed packages are write-once
  and read-only on disk. Resume re-hashes the frozen record and the checkpoint and only adds a segment.
- **Budgets.** Candidate and attempt budgets are frozen with the run; a spent budget refuses new work.
- **Attempts settle once.** Every attempt is reserved before its process starts and settles exactly once
  (`passed`, `failed`, `cancelled`, `timed_out`) with the process tree checked.
- **One device holder.** One model-loading measurement or serving process holds the device lock.
- **Gates before performance.** Correctness, repeatability, quality and resource gates are judged
  against the baseline reference on the frozen workloads; a failed candidate stays inspectable but
  cannot be selected.
- **Selection and serving.** Only the user selects, only a sealed eligible package whose files,
  checkpoint and engine binary still hash to the sealed identity. Serving re-verifies and uses the
  Orvlet Engine's OpenAI-compatible loopback API.
- **No downloads or paid use.** Budgets freeze `allowDownloads: false` and `allowPaidModels: false`.
- **Host facade.** `IEngineBuildHostService` (`hostContract.ts`) is how the window (RPC channel
  `engineBuilds`) and the agent's EngineBuild tool reach the owner. Requests are `unknown` and are
  validated with `@orvlet/shared/engine-builds-host`; the agent may only read, propose (as
  `agent:<name>`) and evaluate, in its own workspace. The facade keeps only this Host process's
  running evaluation and serving engines; a served engine's bearer token leaves it only as the stored
  credential of the model provider the user registers with `useAsProvider`.
- **Kernel candidates.** A profile may carry `fusedDecode` (tuning only; the engine generates the Metal
  source). The runtime reads `fusedDecodeSources`, verifies each source against its SHA-256 and keeps
  name, digest and size (`kernels`) plus the sources (`kernelSources`) in the measurement. Correctness
  needs kernels and `fusedForwards > 0`. The seal holds `kernels/<name>.metal`; serving re-reads the
  sources and, on any name or digest difference, ends the process group, releases the lock and refuses.
