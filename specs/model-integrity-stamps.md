# Stat-stamped model verification at load (rows 2244 and 2250)

At load, `MLXEngine.load` checks a model folder's weight files against their recorded SHA-256 (`ModelIntegrity.verify`).
Expected hashes: the folder's download record `.orvlet-model.json` (`files[].sha256`) and the Flint manifest `flint-int4.json`
(`checkpoint_files`); only `.safetensors`, `.gguf` and `.bin` files with a plain name are checked. A folder with no recorded hash is not checked.

After a full check the folder keeps `.orvlet-verified.json`: per file the size, device, inode, modification and change times in
nanoseconds and the hash, taken from the stat recorded **before** hashing (`ModelDownloadManager.digest` also refuses a file that changed while
it was read). A later load compares each file's current stat and recorded hash with its stamp: equal means the file is accepted **without being
read**; any difference (touching one byte changes the modification and change times) hashes that file in full again, and a mismatch throws
`checksum` naming the file and drops its stamp. A folder that cannot be written is simply hashed again next time. A missing shard is left to the
completeness checks (`HubModelFiles`, specs/flint-manifest-shard-set.md).

Tests: `ModelIntegrityStampRow2244Tests` (synthetic folders; the real 22.6 GB Flint build via `ORVLET_ENGINE_TEST_FLINT_FOLDER`).

## Verification-cache identity boundary (2026-11-18)

The exact `.orvlet-verified.json` file is verifier-owned cache state, not a model artifact.
Creating, updating or removing it during integrity verification must not change LocalMLXModel's
artifact membership or content identity. All other admitted JSON/Jinja/weight files, including
`.orvlet-model.json` and similarly named files, retain the existing membership and stat checks.
This exclusion grants no weight verification bypass: ModelIntegrity still checks the recorded
weight hashes and validates current file stamps independently.
