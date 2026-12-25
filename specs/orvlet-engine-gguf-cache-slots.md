# GGUF saved prompt-cache slots

The Orvlet Engine's existing `GET /orvlet/cache/slots` and `POST /orvlet/cache/slots/{name}/{save|restore|erase}` routes also persist llama.cpp state for eligible GGUF models. The API and `EngineModelHost` remain the admission/turn boundary; this feature adds no route and never loads or replaces a model.

## State owner and eligible workflow

- `NativeGGUFModel` / the llama.cpp bridge remain the only owners of an accepted GGUF context, its token history, and its prompt-cache partition. The Swift service layer may request a snapshot or install one only while holding the existing exclusive engine turn.
- Save and restore are supported only for one-at-a-time GGUF contexts with prompt reuse enabled. Batched GGUF requests are rejected because the current retained rolling context is not a batch sequence slot. A save requires a successful kept context for the named partition; absent state is 404. A restore requires a state directory and a loaded matching model; slot operations never load a model.
- Save captures llama.cpp's sequence-0 state and the exact token history held by that context. Restore first builds a fresh context with the same context and prefill-batch configuration. It installs into that candidate, verifies the serialized byte count and sequence position against the token history, and only then replaces the currently kept context. A failed read or partial install clears and destroys the candidate; no partially restored context can reach generation.
- Existing MLX safetensors slots and their metadata/admission rules remain unchanged. GGUF state uses a one-tensor safetensors file (`gguf_state`, `U8`) with an explicit `orvlet.backend=gguf` marker and versioned metadata. The payload has a SHA-256 digest. MLX restore continues to require its raw-boundary state and rejects a GGUF slot.

## Identity and limits

- A GGUF slot is bound to the complete loaded model file identity, the pinned llama.cpp bridge revision, the prompt-cache partition, context-token count, prefill-batch size, KV type (`fp16`), and flash-attention mode. Tokens are stored with the state; raw session IDs and cache keys/salts are not stored.
- Restore checks those fields against the current loaded GGUF model before reading the state payload. It also verifies every token ID is within the loaded vocabulary, the state digest, the sequence state length, and the restored last position. Any mismatch is refused without replacing the existing kept context.
- All slot kinds share the existing 16-slot, 4 GiB per-slot, 16 GiB total, and 1 GiB free-volume reserve. Files remain confined to `{stateDirectory}/cache-slots`, mode 0600 in a 0700 folder, written through a temporary file and atomic rename. Names remain the existing ASCII slot-name contract.
- GGUF clear, unload, prompt-reuse disable, or model replacement discards the in-memory kept state under the current owner; named disk slots remain until explicitly erased. Erase accepts only the slot name and removes the one file inside the engine-owned folder.

## Failure behavior

- 400: invalid name, malformed or corrupt state file, wrong file format, unsupported KV/context data, or absent state directory.
- 404: the requested GGUF partition has no kept state, or the named slot does not exist.
- 409: no matching GGUF model is loaded, prompt reuse is disabled, a different partition/model/runtime/context configuration is loaded, or the model uses batched serving.
- 507: slot count, per-slot size, total-size, or free-volume limits refuse a save.
- A failed save leaves no new or partial file. A failed restore releases all candidate llama.cpp state and preserves the previously accepted context unchanged.

## Acceptance

- Source tests cover file permissions and limits, exact metadata and digest checks, state-boundary rejection, cross-backend refusal, and clear-on-failed-install behavior.
- A real GGUF fixture must complete: generate once under a key; save and list; continue with the in-memory state; clear the hot GGUF cache; restore; continue with the restored state; compare cached-token counts and exact temperature-zero output with both the in-memory and uncached continuations; erase and verify disappearance. Also verify wrong model/partition/context, malformed bytes, and batched load refusal.
- Real-model compilation and execution use the existing native test model fixture. A skipped model fixture is not acceptance.
