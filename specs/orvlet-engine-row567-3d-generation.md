# Orvlet Engine: bounded local 3D scene generation

## Scope

`POST /v1/3d/generations` turns a prompt into a small, low-poly glTF 2.0 binary (`.glb`) scene. The
caller names an existing Orvlet Engine chat model. That model returns a schema-constrained scene
description; the engine validates the values and constructs all mesh data itself from a fixed set of
box, sphere and cylinder primitives. The response is a real GLB that opens in a glTF viewer. This is
not a trained image-to-3D or 3D diffusion model, and it does not produce arbitrary topology,
textures, rigging or animation.

The endpoint uses the same loopback listener, token authentication, `Host` and `Origin` checks,
connection cancellation, and model admission as chat and image generation. The engine never fetches
a model, executes model-produced code, reads an input path, or writes into a workspace.

## Ownership and generation path

- The local engine chat responder owns model resolution, loading, constrained token generation,
  cancellation and memory admission. This feature calls that public responder contract once; it adds
  no parallel model queue, model cache or accepted state. Requests forwarded by a gateway keep the
  gateway's no-model-load restriction.
- `Row5673DScene` owns request bounds, the structured-output schema, independent scene validation,
  primitive tessellation and GLB serialization. Model text is untrusted input and is never executed.
- The HTTP server owns route/authentication and the optional response encoding. With `url`, the GLB
  store writes only to `{stateDirectory}/scenes3d`, with a generated name, exclusive creation,
  no link following, directory mode 0700 and file mode 0600. Request data cannot choose a path.
  With `b64_json`, no file is written. The store does not prune generated assets.

## Request and response

`POST /v1/3d/generations`, JSON body at most 16 KiB:

| Field | Meaning |
| --- | --- |
| `model` | Required id from this engine's model listing; normal on-request model loading applies. |
| `prompt` | 1–4,000 non-blank characters. |
| `response_format` | `b64_json` (default) or `url`. |

Unknown fields are refused. The engine asks for a JSON object with a title and 1–24 objects. Each
object has a short name, primitive (`box`, `sphere` or `cylinder`), position (each axis −10…10),
scale (each axis 0.1…8) and material color from the documented palette. The schema constrains
generation and the engine independently rechecks every field. The
engine's structured-output subset bounds integers only (`minimum`/`maximum` on `number` is refused), so the
generation schema constrains the object shape, counts, string lengths, enums and that each coordinate is a
number. The −10…10 and 0.1…8 ranges are enforced by the independent check, which fails the request
with 502 rather than clamping, count, finite number, vector bound and
string length before encoding. Invalid model output fails with 502; it is never repaired by inventing
objects.

`b64_json` returns `{created, model, format: "glb", data: [{b64_json}], timings}`. `url` returns the same
metadata with `data: [{url, path}]`; without a state directory it fails without writing. At most 200
engine-generated GLBs may exist in the folder; concurrent saves are serialized. Once full, `url`
requests fail and tell the user to move or remove an old scene. Existing scenes are never pruned or
overwritten. A request that names an unknown model follows the normal model-not-found response.
Other failures preserve the engine's 400/401/403/404/503/502 semantics. Chat models in `/v1/models`
add the `3d_generation` capability, since any listed chat model can be named here. The route reads
the request priority like the other model-turn routes, and the engine process passes its state
directory to the listener so `url` output is available in production.

The GLB has one glTF 2.0 scene, one node and mesh per validated object, fixed vertex/index limits,
PBR base colors and no external buffers, images, URI references, scripts or extension payloads.
The serializer writes a valid GLB header and aligned JSON/BIN chunks; it does not return a
placeholder or progress receipt.

## Verification

- Focused Swift tests validate request parsing, schema-bounded objects, independent rejection of
  malformed/non-finite/out-of-range model output, primitive topology and normals, GLB chunk lengths
  and 4-byte alignment, output folder/file confinement and permissions, and an authenticated HTTP
  generation using a stand-in local responder whose output is parsed as GLB.
- A separate real-model acceptance run must use an already installed local chat model, request a
  scene, parse the returned GLB with an independent glTF reader, and open the artifact in a viewer.
  A stand-in responder test alone does not establish model quality or live Engine acceptance.
- `Row5673DRealModelAcceptanceTests` is that run in Swift, opt-in with `ORVLET_ENGINE_TEST_3D_HOME` and
  `ORVLET_ENGINE_TEST_3D_MODEL` (and `ORVLET_ENGINE_TEST_3D_OUTPUT` to keep the files): the engine's own model
  host answers through the authenticated route with `response_format: url`, and the test reads each GLB with
  its own structural check (header, chunk types and alignment, buffer and view bounds, accessor indices, no
  URIs). Run 2026-10-06 (M5 Max) with mlx-community/Qwen3-8B-4bit through a read-only link: two prompts gave
  6-mesh scenes (321 and 279 vertices, 11.4 s and 6.4 s wall). Blender 5.2's glTF importer read both files
  (6 mesh objects each, matching vertex counts) and rendered them. Layout quality is the chat model's: the
  scenes are recognizable but crude (floating parts, boxes where spheres were expected).

## 3D panel (desktop app surface)

Settings → Model library → **3D** is the app surface for this endpoint. It lists the engine's chat
models with the `3d_generation` capability (the first is preselected), takes a prompt of 1–4,000
characters and **Generate scene** asks Main to call `POST /v1/3d/generations` with
`response_format: url`. The engine writes the GLB into `{dataRoot}/engine/scenes3d` (the engine's
state directory); Main never writes scene files.

- **Ownership.** The engine owns generation and the file. Main owns one validated platform channel
  (`orvlet:engine-scenes3d`, actions `models`, `generate`, `list`, `read`, `reveal`) and only the
  in-memory prompt/model/time of scenes generated in its lifetime. The renderer reaches it through
  `IPlatformService.engineScenes3d`; the engine's token never leaves Main, and the service refuses a
  non-loopback engine endpoint before sending.
- **Confinement.** Main accepts only names of the engine's pattern
  (`scene-YYYYMMDD-HHMMSS-xxxxxxxx.glb`), resolved inside the scenes3d folder, plain files (no
  links) of at most 8 MiB. The service keeps only the last path component of the engine's answer and
  refuses a name outside that pattern. Request objects are strict; unknown fields are refused.
- **One run per window.** A second Generate in the same window while one runs is refused, not queued.
  Closing the window aborts the request.
- **Viewer.** After generation, and for any gallery entry (**Show**), the renderer decodes the GLB with
  a bounded reader (`readGlbScene`: GLB 2.0 header and chunk bounds, accessor/view bounds, index
  range, triangles only, no URIs) and draws it on a 2D canvas: node translation and scale, base
  colors, back faces culled, painter's order, drag to turn. A file that fails the reader is reported
  as not shown. **Show in Finder** reveals the file.
- **Failures.** Engine errors (unknown model, invalid model output 502, full folder) are shown as
  the engine's message; a generation whose file is not in the folder is reported as not saved.

Verification: `tests/scenes3d-app-surface.row567.test.ts` (service request/answer and name refusal,
Main generate/list/read/reveal with link and name refusal and the one-run slot, GLB reader and
projection). The real acceptance is
`tests/fixtures/scenes3d-app-surface-real-app.row567.mjs`: the source-built desktop app with its real
engine and an installed local chat model generates a scene from the 3D tab and the GLB in the
engine's folder is checked independently.

## Row 567 coverage boundary

This adds local prompt-to-3D primitive scenes to the existing image generation and Apple system-voice
speech paths. It does not provide temporal video generation, music generation, learned 3D geometry,
personal voices or neural TTS. Those remain Partial until a locally available, licensed model path
and real outputs are implemented and accepted. Never report the broad image/video/music/3D/TTS row as
Have from this endpoint or from configuration alone.
