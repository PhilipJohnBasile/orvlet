# Explicit external training jobs and artifact recovery (row 1562)

Status: specified 2026-10-13 before implementation. Narrows the "External execution" paragraph of
`specs/training-and-creation-capabilities.md`. Applies on top of `specs/train-and-export.md`; every rule
there (Main owns jobs, one validated IPC request, no telemetry, no hidden network) still applies.

## Goal and boundary

A user can send a training dataset to a **provider they configured themselves**, start a fine-tuning
job there, watch it, cancel it, restart Orvlet without losing or duplicating it, and keep any artifact
the provider lets them export. Nothing happens until the user acts. There is no default provider, no
catalog, no bundled account and no automatic fallback from a failed local job.

Out of scope: choosing a provider for the user, billing or account creation, fabricating
entitlements, uploading anything other than the exact file the user reviewed, and local export of
weights a provider keeps hosted.

## Ownership

| State | Owner | Where |
| --- | --- | --- |
| Provider profiles (label, base URL, protocol flavor, declared price, artifact policy) | Main (`TrainingSupervisor`) | `{dataRoot}/training/external/v1/profiles/<uuid>.json` |
| Provider credentials | Main, sealed with the OS credential port (`CredentialEncryptionPort`) | `{dataRoot}/training/external/v1/credentials.json` (ciphertext only) |
| Upload reviews (the approved file identity) | Main | `.../reviews/<uuid>.json` |
| Jobs and their history | Main | `.../jobs/<uuid>.json` |
| Retained artifacts | Main | `.../artifacts/<job uuid>/` |

Directories are `0700`, files `0600`, writes use a private staging file and atomic rename, all I/O is
asynchronous. The renderer holds only a projection returned by Main through `trainAndExport`. The
secret is accepted once by `saveExternalTrainingCredential`, is never returned, logged, put in an event
or error text, or written to any job file (provider error text is scrubbed of the secret before it is
stored).

## Provider profile

- `baseURL` must be `https://` (a loopback host may use `http://` for a local provider-compatible
  server). It may not contain credentials, a query or a fragment. Requests never follow redirects: a
  redirect is an error, so the credential cannot be replayed to another host.
- `flavor` is `openai-fine-tuning`: the widely implemented REST contract `POST /files` (purpose
  `fine-tune`), `POST /fine_tuning/jobs`, `GET /fine_tuning/jobs/{id}`, `POST .../cancel` and
  `GET /fine_tuning/jobs?limit=`. Support for a given hosted service is only claimed after a real
  account job (see Acceptance).
- `pricePer1MTrainingTokensUSD` is entered by the user from the provider's price list. Orvlet labels
  every cost derived from it as an estimate using the user's declared price.
- `artifact` is `provider-only` (the provider keeps the weights; Orvlet records the model name) or
  `adapter-download` with a path template that contains `{jobId}`, a byte cap and nothing else. The template is rejected if any `/`-separated segment is `.` or `..`, so a user-entered template cannot reach other paths on the provider host with the credential. Orvlet
  never assumes a provider can export.

- Train → External training jobs offers **Remove profile…** for the selected profile. Confirmation
  names the profile and host. Main deletes the local profile and its saved credential, preserving
  job records, retained artifacts and the provider's data. A non-terminal job blocks removal.
  The renderer keeps the selection and shows the refusal if Main rejects the request.

## Upload review and approval

1. `reviewExternalTrainingUpload` reads the dataset file (absolute path, regular file, at most 256 MiB),
   hashes it and counts records. For this flavor every line must be a JSON object with a non-empty
   `messages` array. It stores a review naming the profile, the destination host, the file name, bytes,
   SHA-256, record count, the estimated token count (bytes / 4, labelled an estimate), and the
   retention statement "The provider keeps this file until you delete it with the provider".
2. `submitExternalTrainingJob` requires that review ID, the file SHA-256 the user saw, the typed
   destination host, `approveUpload: true`, the provider base model name, epochs and a budget ceiling
   in USD. Main re-hashes the file; a changed file, a different host, a consumed review (single use) or
   an estimate above the ceiling is refused before any network call.
3. The credential, if absent or undecryptable, refuses the submission before any network call.

## Submit, identity and duplicate safety

Order of persisted facts: the job is written in `submitting` before the first request; the provider
file ID is persisted before the job-create request; the provider job ID is persisted as soon as it is
returned. Orvlet never retries a create request. If Orvlet stops, the network fails or the response is
lost after a create request was sent, the job becomes `submission-unconfirmed` with no hidden retry.
`reconcileExternalTrainingJob` lists the provider's jobs once and adopts the one whose training file
equals the persisted provider file ID; it never creates a job. If none matches the user may
`abandonExternalTrainingJob`. A new submission needs a new review and approval, so a charge can only be
duplicated by a deliberate second approval.

## Status, budget and reconnect

- States: `submitting`, `submission-unconfirmed`, `queued`, `running`, `cancelling`, `succeeded`,
  `failed`, `cancelled`. The raw provider status is kept beside the mapped state. Terminal states never
  change again (late provider answers are recorded as events only).
- Main polls each active job at most every 30 s while Orvlet runs and polls once per explicit Refresh.
  After a restart, active jobs with a provider job ID resume polling without resubmitting. A failed
  poll records an event and waits for the next tick; it is not retried sooner.
- Cost so far is `trained_tokens / 1e6 * declared price`. When it reaches the ceiling Main sends one
  cancel request, marks the stop reason `budget-exceeded` and records the figures. A provider billing
  or quota refusal ends the job as `failed` with stop reason `provider-billing`.
- HTTP 401 or 403 sets attention `auth-expired` and stops polling that job until the user saves a new
  credential; the job and its history are untouched.

## Cancellation race

`cancelExternalTrainingJob` records the request time and `cancelling`, sends one cancel request and
then reads the provider status. The provider's answer wins: `cancelled`, or `succeeded`/`failed` if it
finished first (an event states that the cancel lost the race). Cancelling a terminal job is refused.

## Artifact recovery

`fetchExternalTrainingArtifact` is allowed only for a `succeeded` job whose profile is
`adapter-download`. The download is size-capped, hashed and must be a structurally valid safetensors
file (header length, JSON header, tensor offsets matching the file size) before it is renamed into
`artifacts/<job>/adapter.safetensors`. The job then records `retained` with SHA-256, bytes, tensor
count, source host and time. A `provider-only` profile ends as `provider-only` with the provider model
name; Orvlet does not claim a local artifact. Expiry of a remote URL later does not remove a retained
file. Retaining never places anything in the adapter library; that is the separate explicit action below.

### Provider job IDs

A provider-supplied job ID is used in URL paths (`/fine_tuning/jobs/{id}`, the artifact template), so
`parseRemoteJob` accepts only a conservative ID (`[A-Za-z0-9][A-Za-z0-9._:-]{0,255}`) and rejects `.`, `..`
and anything else. A record with a refused ID is treated as a malformed (ambiguous) answer, and
`listFineTuningJobs` skips it, so a provider cannot steer a credentialed request to another path on its host.

### Admission into the adapter Library

`admitExternalTrainingArtifact {jobId, adapterId, name, baseModel, rank, scale, numLayers,
approveAdmission: true}` is an explicit user action for a `succeeded` job whose artifact is `retained`.
A provider's weights carry no Orvlet record, so the user declares the base model catalog id and the LoRA
shape; Orvlet does not guess them. Main then:

1. refuses without a configured adapters folder, when `{adaptersRoot}/<adapterId>` already exists, or
   when the job was already admitted (`admittedAdapterId`);
2. re-hashes the retained file and refuses if it differs from the recorded SHA-256;
3. inspects the safetensors header: every tensor name must end in `lora_a` or `lora_b`, each `lora_a`
   needs a matching `lora_b` with the same prefix, 2-D shapes must agree with the declared `rank`
   (`lora_a` second dimension, `lora_b` first dimension), and the tensor count must match the retained
   record. Anything else is refused with a reason and nothing is written;
4. stages a folder next to the library (`.admit-<uuid>`), copies the weights as `adapters.safetensors`,
   writes `adapter_config.json` (`fine_tune_type: "lora"`, `num_layers`, `lora_parameters {rank, scale,
   dropout: 0}`) and `.orvlet-adapter.json` (the usual record with `datasetSHA256`, `datasetName` and
   example count from the job's reviewed upload, `adapterSHA256` of the copied bytes, and the passthrough
   fields `source: "external-provider"`, `externalJobId`, `providerHost`, `providerJobId`), verifies the
   copy's SHA-256, then renames it into place atomically. Hyperparameters other than `rank`, `scale`
   and `numLayers` are schema placeholders (the provider's training settings are not known), and
   `iterations` is 0.
5. records `admittedAdapterId` and an `adapter-admitted` event on the job.

The engine's own load-time checks (base model id, tensor names and shapes against the base) still run
when the adapter is loaded; admission does not claim the adapter fits that base.

## History

Jobs are never deleted by Orvlet. Removing a profile is refused while it has an active job, and keeps
completed history readable (the job stores a snapshot of the profile label, host and declared price).

## Acceptance

Deterministic: `tests/external-training-jobs-row-1562.test.ts` runs the real Main service against a
loopback HTTP server that speaks the flavor's REST contract, with real files and restarts. A loopback
contract server is not a provider: it proves Orvlet's behaviour, not any hosted service's.

Open until the owner supplies an account: a bounded real job at a hosted provider (upload scope, cost,
polling, reconnect, a real cancel and the provider's real artifact policy). That gate is not claimed.
Row 1562 was re-scoped on 2026-10-18 to a user-owned SSH runner instead of a hosted account; that
route, with its real acceptance, is `specs/runner-training-jobs-row-1562.md`.

## Executed (2026-10-13, branch `wf/row1562`, Node 26.9.0)

| Check | Result |
| --- | --- |
| `tests/external-training-jobs-row-1562.test.ts` (19 tests: review/approval gates, exact upload bytes, secret hygiene, lost-create reconcile, crash classification, cancel race, budget ceiling, billing refusal, auth expiry, redirect refusal, artifact validation and retention, profile rules, supervisor routing) | 19/19 pass |
| `packages/ui/test/trainExternalJobsRow1562.test.tsx` | 2/2 pass |
| `pnpm typecheck`, `pnpm architecture:check` | exit 0 / OK, 0 new violations |
| oxlint on every touched file | 0 warnings, 0 errors |
| `tests/fixtures/external-training-jobs-real-app.row1562.mjs` (source Electron, isolated home, mock keychain, loopback contract server, full app restart) | passed, 12 checks (including admission through the UI); receipt in `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1562/` |

## Not run

- A job at any hosted provider (needs an owner account, a bounded budget and that provider's real
  artifact policy). Nothing here claims a hosted provider works.
- A second wire flavor (e.g. a provider with a different REST shape) and a real exportable adapter from
  a provider that offers one.
