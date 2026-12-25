# Skeletal-animation generation from a user-placed motion model (row 1454)

## Goal

Generate a skeletal animation from a prompt using a licensed text-to-motion model the user places
on disk, and export its skeleton, duration and motion data as BVH. Orvlet downloads nothing and
ships no model weights: with no model placed, the surface reports the missing model by name and
offers no fake generation.

## Behavior

- A placed model is a manifest file (`motion-model.json`) describing the model the user put on
  disk: its name, its licence (required, named by the user), the skeleton it animates (joint
  names, parents and offsets) and its frame rate (`@orvlet/shared/motion-generation`).
  `admitMotionModel` validates it strictly: unknown format, a missing licence, a joint whose
  parent does not exist, a cycle, duplicate joints or an out-of-range frame rate are each refused
  with a named problem. Admission never fetches anything.
- `motionGenerationAvailability` is the surface state: with an admitted model it can generate;
  without one it reports `missing-model`, names the expected manifest and offers no generation.
  There is no built-in fallback model and no silent substitute.
- `generateMotion` is deterministic for a given admitted model, prompt and duration: the prompt
  seeds per-joint sinusoidal channel curves (root translation plus ZXY rotations). This is the
  fixture-model engine contract — the same admission, generation and export path a real placed
  model's runtime plugs into; the shipped fixture model is a tiny weights double for tests, not a
  learned text-to-motion network, and the UI must say which model produced a result.
- `exportBvh` writes standard BVH: the `HIERARCHY` skeleton (nested `JOINT`/`End Site` blocks
  with `OFFSET` and `CHANNELS`) and a `MOTION` section whose frame count and frame time give the
  exact duration. `parseBvh` reads that format back (joint count, frame count, duration, channel
  values) so tests verify the export through a reader, not by string matching.

## Verification

- `tests/motion-generation.row1454.test.ts` against the fixture model in
  `tests/fixtures/motion-fixture-model.row1454.json`: admission accepts the fixture and refuses
  each named defect; a run's BVH export parses back with the fixture's joint count, the requested
  frame count and duration, and deterministic channel data; with no model placed, availability
  names the missing manifest and `generateMotion` is unreachable (no fake generation).

## Product wiring (2026-10-18)

The Host reads the user-placed manifest from `~/.orvlet/motion/motion-model.json` through `createMotionGenerationAccess` (`packages/services/src/system/motionGenerationAccess.ts`) on the system service: `getMotionGenerationAvailability` (missing-model names `motion-model.json`; a placed-but-invalid manifest reports the named defect) and `generateMotionBvh` (admitted model only; returns the BVH text plus model name and licence). Nothing is downloaded and there is no model-free generation. Settings → Media → Create → Text to motion (`MotionGenerationSettingsGroup`, `useMotionGeneration` hook) shows the availability message verbatim and generates only when a model is placed.

- `tests/wave3-wiring-a.row1530-1536-1454.test.ts`: copies the fixture manifest into a temporary home, generates through `createSystemService`, and parses the BVH back (joint count, frame count, duration); with no manifest it asserts the missing-model refusal.

## Placed model runtimes and glTF export (2026-10-24)

The fixture format alone cannot run a real network, so a second manifest format lets a user-placed
model run through its own local program. Orvlet still downloads nothing and ships no weights or
model code.

- `format: "orvlet-motion-runtime-v1"`: the same `name`, required `license`, `fps` and `joints`
  as the fixture format (`amplitudeDeg` is unused), plus `runtime: { command, args? }`. `command` is a
  path inside the folder that holds `motion-model.json`, either relative or absolute. A path that
  resolves outside that folder, or that is not an executable regular file, is refused with a named
  problem. `args` holds at most 32 strings.
- Generation (Host only, `motionGenerationAccess.ts`): the Host spawns `command args…` with no
  shell, the model folder as working directory, and an environment that keeps only `PATH`, `HOME`,
  `LANG` and `TMPDIR`. It writes one JSON request to stdin:
  `{ "protocol": "orvlet-motion-runtime-v1", "prompt", "durationSeconds", "fps", "frameCount", "joints": [names in manifest order] }`.
  It then reads one JSON response from stdout:
  `{ "frames": number[frameCount][3 + 3 × joints] }`, with rows in the BVH channel order (root
  X/Y/Z position, then Z/X/Y rotation in degrees for each joint in manifest order). The run is
  killed after 300 s or when stdout exceeds 64 MiB. A non-zero exit, a wrong frame or channel
  count, or a non-finite value is refused with the runtime's last stderr line (at most 500
  characters), and nothing partial is returned. Only one runtime run is in flight at a time; a
  second request is refused while one runs. Admission never starts the program.
- The result names the model and licence from the manifest, as the fixture result does.
  `generatedBy` says `runtime` or `fixture`, so the UI can show which engine produced the motion.
- glTF export (`@orvlet/shared/motion-generation-gltf`, pure): `exportGltf(motion)` writes glTF
  2.0 JSON with one embedded base64 buffer. It has one node per joint (parent/child from the
  skeleton, `translation` = offset), a root `scene`, and one animation with a time accessor
  (`min`/`max` set; the last key equals the duration minus one frame), a root translation channel
  (LINEAR) and one rotation channel per joint. The rotation channel's quaternion is composed in
  BVH ZXY order (q = qZ · qX · qY). `parseGltfMotion` reads it back: joint names, parents, frame
  count, duration and the per-frame root translation and quaternions. Tests verify the export
  through this reader and against the BVH of the same motion.
- `generateMotionBvh` (system service) also returns `gltf`. Settings → Media → Create → Text to
  motion shows both and offers Save BVH and Save glTF downloads of the text.

### Verification

- `tests/motion-generation-runtime.row1454.test.ts`: admission of the runtime format and its
  path and executable refusals; the shipped fixture runtime
  (`tests/fixtures/motion-runtime-fixture.row1454/`, a tiny scripted double, not a learned model)
  run through the real Host spawn path; and refusals for a wrong frame count, a non-finite value,
  a non-zero exit, a timeout and a concurrent request. glTF export parses back with the same joints,
  frame count and duration as the BVH, and its quaternions match the BVH Euler angles.
- A real licensed text-to-motion network is not shipped or downloaded. Running one requires the
  owner to choose a model whose licence they accept (public text-to-motion weights are trained on
  AMASS/HumanML3D, whose licences restrict use), place it with an adapter command, and generate.
