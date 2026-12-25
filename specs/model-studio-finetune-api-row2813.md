# OpenAI-compatible fine-tuning API (row 2813)

Train → Model Studio → **Fine-tuning API** (off by default). When on, Main listens on `127.0.0.1` (ephemeral port, shown as the base URL, loopback peers only) and serves `POST /v1/files` (multipart, `purpose=fine-tune`, chat/completion/text JSONL, validated with the Train dataset rules), `GET /v1/files/{id}`, `POST /v1/fine_tuning/jobs` (`training_file`, `model` = a local MLX model id or name, `suffix`, `hyperparameters.n_epochs|batch_size|learning_rate_multiplier`; `validation_file` is refused), `GET /v1/fine_tuning/jobs[/{id}]` and `POST …/{id}/cancel`. Each job is an ordinary `startTraining` through the supervisor (licence gate, busy check, power policy apply; it shows in Train and the adapter is saved), status maps `queued/running/succeeded/failed/cancelled`, and `fine_tuned_model` is `ft:<model>:<suffix>:<adapter id>` once complete. Errors use OpenAI's `{error:{message,type,param,code}}`.
Keys: **Create key** makes `orvlet-ft-<64 hex>`, stored as a SHA-256 hash, shown once, revocable; a request without a valid key gets 401. They are separate from the Engine API keys (the Swift engine is not involved), so this endpoint is served by Orvlet Main on its own loopback port rather than by the engine process on the Engine API port.

Not covered: the Engine API port itself, `validation_file`, the other OpenAI fine-tuning endpoints (events, checkpoints), non-MLX base models.

## Verification
`tests/studio-finetune-api-row2813.test.ts` and `tests/studio-finetune-api-server-row2813.test.ts` (real HTTP against the supervisor with a fake trainer); real run receipt `docs/parity-workstreams/receipts/n12-20261031/row2813/` (a real small model fine-tuned through the API by a script).

## Not run

- Clients other than a plain HTTP script (the OpenAI SDKs were not run); the Engine's own port does not serve this API (Main serves it on its own loopback port).
