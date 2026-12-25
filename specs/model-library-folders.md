# Ordered model-library folders

Settings → Model library offers Library folders: add a local directory, move it up/down, remove its
registration, or reveal it in Finder. These roots are read-only. The existing Models folder remains
the sole managed download/training/export destination; removing a root never deletes or moves files.
Unavailable volumes remain registered and show a scan problem while other folders remain usable.

The settings service persists `orvletModelLibraryFolders`, an ordered list of `{id, path}`. An absent
or invalid legacy value reads as an empty list without resetting unrelated data. New writes reject
invalid IDs, relative paths, the filesystem root, duplicate IDs/paths, more than 32 roots or over 16 KiB of UTF-8 path data.
IDs remain stable when reordered. No SQL or existing-model-ID migration is required.

Saved provider and conversation model selections can outlive a folder registration. **Restore
folder** in Library folders lets the user enter the original ID (the component after `library/`)
and choose the original library root. When saved Orvlet Engine provider models reference one or
more unregistered `library/<id>/…` folder IDs, Library folders surfaces those missing IDs with an
explicit per-ID **Restore** action that opens the native folder picker for that ID. Saving uses
the same validation, persistence and acknowledged scan as adding a folder. A cancelled picker makes
no change. The restore is explicit: a saved model selection alone never authorizes scanning a path,
and an existing folder ID cannot be overwritten. When the model is still at its original relative
path, the restored root makes the exact saved ID available to both model loading and context
admission. Adding a new folder still assigns a fresh ID.

When a chat or agent request fails Engine load with `model_not_found`, Host request authorization
reports the missing model directly instead of presenting it as a memory-admission refusal with
unverified provider alternatives. Using the Engine's read-only status, it tells the user when a
`library/<id>/…` folder ID is unregistered (pointing to Settings → Model library → Library folders
to restore `<id>`), when the registered folder's volume is unavailable, or which active Models
folder was searched for an `orvlet/…` model.

Main passes the list as `libraryFolders` in Engine options. Engine owns discovery and availability;
the local Host exposes its result through the existing provider settings service. This feature is
local to this Mac even when a remote workspace is selected. Older engines without capability
`model-library-folders` are explicitly unsupported for these controls.

Existing cache IDs/discovery remain unchanged. Added roots scan in saved order and deterministic
path order within each root. Added models use `library/<root-id>/<relative-path>` IDs, keeping
different same-named artifacts individually selectable without redirecting saved selections on a
reorder. Existing sources win canonical-path duplicates, then the first added root wins aliases.
Entries expose their root ID, source `library`, and `deletable: false`. The existing MLX, GGUF/split,
embedding and Diffusers assessment paths are reused. Hidden/incomplete artifacts are skipped. A
bounded scan (16 directory levels/50,000 entries per root) reports truncation, and directory symlinks
outside the canonical root are never followed. A root may itself be a complete model directory.

Changing roots invalidates discovery. A scan captures a configuration revision; a stale result is
discarded and a caller obtains current results. Explicit refresh acknowledges saved Engine options
before listing. Main serializes configuration reads and acknowledgments; an older asynchronous settings read cannot arrive after a newer configuration. UI ignores superseded refresh replies. Active inference may finish with its admitted model; subsequent loads/requests
resolve the current artifact and compare its canonical path as well as model ID/profile before
reusing weights. Removing a root makes its models unavailable to future requests. Embeddings,
images and draft selections retain the same artifact-identity protection.

The Engine reports the accepted folder configuration and scan status. UI waits for an acknowledged
refresh rather than a fixed delay. Failed saves/scans remain visible, with no false applied state.
No extra model catalog, task owner or polling service is introduced.

Deletion remains restricted to the managed Models folder. Added roots never acquire deletion
rights, even when nested within or aliased to that folder. Loaded-model refusal, split-GGUF rules,
canonical containment and top-level symlink rejection remain intact. Existing download/export jobs
keep their originally captured destinations.

Verification covers compatible settings reads/writes, saved order, unavailable volumes, stable IDs,
canonical deduplication, stale scans and loading identity. Native tests and a rebuilt Engine must
discover and generate from a real model in an added root before the capability is qualified.
