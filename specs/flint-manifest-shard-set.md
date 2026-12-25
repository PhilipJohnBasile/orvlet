# Flint shard set must equal the manifest (row 2241)

A Flint folder (`flint-int4.json` with `checkpoint_files`) is refused before load, naming the file, when:

- the manifest names a file with a path separator (`/` or `\`) or `..`: "flint-int4.json names `<name>`, which is not a plain file name.";
- the manifest names more than 256 weight shards;
- the folder holds a `model-*.safetensors` the manifest does not list: "`<file>` is in the model folder but not listed in flint-int4.json."

`HubModelFiles.manifestProblem(_:)` returns that message (nil when fine or when there is no manifest). `HubModelFiles.complete` treats such a folder
as incomplete (it is not listed as installed), and `LocalMLXModel.validate()` throws it as `invalid_model` so a load names the file.
Tests: `FlintManifestShardSetRow2241Tests` (extra shard, four path-separator spellings, no manifest, the real folder via `ORVLET_ENGINE_TEST_FLINT_FOLDER`).
