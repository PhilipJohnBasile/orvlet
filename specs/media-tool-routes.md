# Media tool routes: local, runner and hybrid creation (rows 1565, 1567, 1570)

Status: implemented 2026-10-18. Extends `specs/media-creation-jobs.md` (job contract),
`specs/sound-timeline.md` (sound effects and ambience) and `specs/movie-projects.md` (movie shots).
Re-scope decision: the external route of these rows is a **machine the user owns** reached over SSH
(a runner environment, `specs/cloud-runner-sessions.md`), not a hosted provider account. Orvlet
operates no service, holds no provider credential and bills nothing.

## Route file

`~/.orvlet/media-routes/v1/routes.json` (the Host's data root; the CLI reads the same path). Read on
every call; a file that does not parse is reported (the Host logs it, `orvlet sound` refuses with the
reason), offers no routes and is never rewritten. Schema and rules: `@orvlet/shared/media-tool-routes`.

```json
{ "schema": 1,
  "routes": [
    { "id": "ace-step", "label": "ACE-Step 1.5", "on": "local",
      "command": ["/abs/venv/bin/python", "/abs/scripts/media-tools/orvlet_media_tool.py", "music", "--model-dir", "/abs/ACE-Step--Ace-Step1.5"],
      "model": "ACE-Step/Ace-Step1.5 acestep-v15-turbo", "revision": "19671f40…", "license": "MIT",
      "modalities": { "music": { "maxCount": 1, "minDurationSeconds": 10, "maxDurationSeconds": 120 } },
      "timeoutMinutes": 30, "env": {}, "passEnv": [] },
    { "id": "cogvideo-box", "label": "CogVideoX-2b", "on": "runner",
      "environment": "media-box", "expectedIdentity": "ssh://media-box/~/orvlet",
      "command": ["/opt/orvlet-media/venv/bin/python", "/opt/orvlet-media/orvlet_media_tool.py", "video", "--model-dir", "/models/CogVideoX-2b", "--text-encoder-dir", "/models/t5-v1_1-xxl"],
      "model": "zai-org/CogVideoX-2b", "license": "Apache-2.0",
      "modalities": { "video": { "maxCount": 1, "maxDurationSeconds": 6, "acceptsInputAssets": true } },
      "timeoutMinutes": 60 } ],
  "hybrids": [
    { "id": "still-then-motion", "label": "FLUX still here, CogVideoX motion on the runner",
      "first": "local:orvlet-engine-image", "firstModality": "image", "firstSettings": { "size": "720x480" },
      "second": "runner:cogvideo-box", "modality": "video" } ] }
```

- Route ids as jobs see them: `local:tool:<id>`, `runner:<id>`, `hybrid:<id>`. Ids are lowercase
  letters, digits and `-` (at most 40), unique across routes and hybrids.
- `command` is an argv list (no shell on this Mac; on the runner every element is single-quoted). A
  local program must be an absolute path. Orvlet appends the job folder as the last argument.
- `model`, `revision` and `license` are what the user declares; they are copied into every job and
  provenance file. Orvlet does not download, install or verify a model.
- `modalities` declares per-model capabilities: `maxCount` (1-8), optional `minDurationSeconds` and
  `maxDurationSeconds`, `acceptsInputAssets`. Requests outside them are refused before anything runs
  or connects (`unsupported-duration`, `unsupported-count`, `unsupported-input-assets`).
- `env` holds fixed, non-secret values; a name that looks like a secret (`API_KEY`, `TOKEN`, `SECRET`,
  `PASSWORD`) is refused. A local route may name `passEnv` variables copied from Orvlet's own
  environment (values are never stored). A runner keeps its secrets in its own shell profile.
- A runner route names a runner environment and the identity the user saw
  (`ssh://host[:port]/dir`, `runnerIdentity`). When the environment now resolves to another
  identity the route is unavailable with both identities named, and every call refuses before any
  SSH command.

## Tool contract `orvlet.media-tool/1`

The job folder holds `request.json`:
`{ contract, jobId, modality, prompt, durationSeconds?, count, settings, inputs: ["inputs/01-<name>", …] }`.
The tool writes its outputs as regular files in `out/` and may write `report.json` (a JSON object,
at most 64 KiB: model, licence, seed, device, weights SHA-256, samples used). Exit code 0 means the
outputs are complete.

Outputs: 1 to the route's `maxCount` files, names of letters, digits, `.`, `_`, `-`, at most 512 MB
each, with a media extension matching the modality (`image/*` for image, `audio/*` for audio and
music, `video/*` for video). Anything else (no output, a directory or link in `out/`, a `.txt`, an
image for a video request) fails the job with the reason; nothing is kept.

`scripts/media-tools/orvlet_media_tool.py` is the example tool (Apache-2.0), with these licence-clean
models:

| Kind | Model | Licence | Notes |
| --- | --- | --- | --- |
| `music` | `ACE-Step/Ace-Step1.5` `acestep-v15-turbo` DiT, VAE, `Qwen3-Embedding-0.6B` | MIT | 10-600 s, 48 kHz stereo WAV, 8 turbo steps, no 5 Hz language model (not downloaded) |
| `video` | `zai-org/CogVideoX-2b` transformer, VAE, tokenizer + the frozen `google/t5-v1_1-xxl` encoder | Apache-2.0 | text-to-video; with an input image, video-to-video from a still clip of it (strength 0.8); 9-49 frames at 8 fps |
| `image` | `black-forest-labs/FLUX.2-klein-4B` | Apache-2.0 | text-to-image, or an edit of an input image |
| `model3d` | `speridlabs/idol` + `facebook/dinov3-vith16plus-pretrain-lvd1689m` + the FLUX.2-klein-4B VAE | Apache-2.0 / DINOv3 Licence / Apache-2.0 | one object image to a 3D Gaussian splat `.ply` (see "3D model modality") |
| `sound` | none: seeded procedural synthesis plus an optional CC0 sample library | Apache-2.0 (tool), CC0-1.0 (samples) | effects and loopable ambience, mono 16-bit at 44.1/48 kHz |

Why these: Wan2.1-T2V-1.3B (Apache-2.0) needs its 11 GB umt5-xxl encoder (29 GB repository), beyond
the task's download budget and the Mac's free disk; CogVideoX-2b is Apache-2.0, 4 GB to download and
reuses the T5 v1.1 XXL encoder already on the Mac (FLUX.1-schnell's `text_encoder_2`, Apache-2.0).
MusicGen weights are non-commercial. No licence-clean learned sound-effect model runs on a CPU
runner (MOSS-SoundEffect, Apache-2.0, is the local learned route of `orvlet sound` and needs MLX), so
the runner's sound tool is procedural synthesis with CC0 samples whose SHA-256, source and author are
checked and recorded. The tool sets `HF_HUB_OFFLINE=1` and never downloads; ACE-Step runs from a
private checkpoint folder of links so its code-sync step never writes into the user's model folder.

## Local tool routes

Run on this Mac in a private temporary job folder (mode 0700), in their own process group with only
`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `USER`, the route's `env` and its `passEnv`. Cancel sends
SIGTERM to the group, SIGKILL after 5 s; the time limit is `timeoutMinutes`. A local tool route is a
`local` media job route: no consent, nothing leaves the Mac, restart while running is `interrupted`.
GenerateMedia (the agent) may use local tool routes, including `music`.

## Runner tool routes

A runner route is an `external` media job route whose provider is the user's machine:
`provider` is "<label> (runner <environment>)", `runnerIdentity` the expected identity, cost
`0` "nothing billed by Orvlet (your own machine)". Consent is required like any external route:
the user confirms the upload scope (the prompt, plus input assets when present) and running it on
that machine. One job:

1. **Submit** (state `submitting`): the environment is resolved and its identity checked; the job
   folder `<dir>/.orvlet/media-jobs/m-<12 hex>/` is created (umask 077) with `request.json`; each
   input is uploaded with `cat >` over its own SSH connection; the tool starts detached
   (`nohup`, in its own session with `setsid` when the runner has it, bounded by `timeout` when it
   has that), its pid recorded. The provider job id is `<identity>#m-…`. A failure before the folder
   exists, or an identity refusal, is `failed` (definitely not started); a failure after it is
   `submission-unknown` (it may be running; it is never re-submitted).
2. **Follow**: the owning Local Host reads the job's status every 3 s over SSH (one connection per
   read; no other retry): `running`, `cancelled`, `finished <exit code>`, `stopped` (no exit code and
   the process is gone: the runner restarted or the process was killed) or `missing` (the folder was
   removed). A failed read keeps the state and records the reason as the message; a movie shot
   being followed the same way tolerates failed reads until its deadline instead of failing the
   shot on the first one (an identity change still refuses at once). After the route's
   `timeoutMinutes` plus 5, counted from when the provider accepted the job (for a hybrid, from
   stage 2's acceptance, not from the job's creation), the job is `timed-out` (it may still run;
   the user may Refresh or Cancel).
3. **Import**: on exit 0 the status lists every output with its size and SHA-256 (`sha256sum` or
   `shasum -a 256`). Each output is downloaded with `cat` over SSH, refused when it grows past the
   listed size, and imported only when its bytes and SHA-256 match. The tool's `report.json` goes
   into the provenance (`tool`). Then `succeeded`.
4. **Cancel**: the Host writes a `cancelled` marker, sends TERM to the tool's process group (or its
   process tree), waits up to 10 s, sends KILL, and reports `cancelled` only when nothing of the tool
   is alive; the job is then `canceled`. A job that already ended answers "already ended; Refresh
   imports its result", one whose processes survive stays `canceling` with that message.
5. **Restart**: on Host start, jobs in `queued`, `running` or `canceling` with a provider job id are
   followed again from the runner's current state; nothing is started again. A job that was
   `submitting` is `submission-unknown`.

Every read, cancel and download checks the runner's identity against the job's recorded identity;
a job is never followed on another machine. Workspace identity and confinement are those of
`specs/media-creation-jobs.md`. The runner keeps its job folders; Orvlet does not delete them.

## Hybrid routes

A hybrid route chains a local route (`first`, built in or `local:tool:<id>`) into a runner route
(`second`). Its job (`routeKind: "hybrid"`, `stage` 1 or 2):

- Stage 1 runs on this Mac with the hybrid's `firstSettings` (`running`, "Stage 1 of 2 on this
  Mac"); its outputs are kept as artifacts with provenance `stage: 1, stageKind: "local"`. The
  user's input assets go to stage 1 only and stay on this Mac.
- Stage 2 is submitted once to the runner with stage 1's outputs as its input assets; the consent's
  upload scope must be exactly `prompt` and `generatedAssets`. From then on it is a runner job
  (follow, import, cancel, restart above); its artifacts carry `stage: 2`.
- Cancel during stage 1 aborts it (nothing is sent); a stage 1 failure fails the job (nothing is
  sent); a quit during stage 1 is `interrupted`. There is no fallback between stages or routes.
- The route is available only when both stages are, stage 1 makes `firstModality` and stage 2
  accepts input assets for the hybrid's modality.

## Settings → Media

The Create tab shows each route's place in words: "on this Mac", "on your runner ssh://…", or
"stage 1 on this Mac (…), stage 2 on ssh://…". For a runner or hybrid route the consent row names
the runner identity and what is sent ("the prompt and what stage 1 makes on this Mac"; a reference
file stays on this Mac for a hybrid) and states that Orvlet bills nothing; Create stays disabled
until both boxes are checked. Jobs show their stage, the provider job id with the runner identity,
Cancel and Refresh while not terminal.

## Movie shots and sound effects

- Movie projects (`specs/movie-projects.md`, "Media tool routes") offer every video-capable tool
  route as a shot generator: `tool-<id>` (local) and `runner-<id>` (kind `external`, the note names
  the runner and what is uploaded). A runner shot follows the job, imports the clip with its
  SHA-256 checked and cancels the job on the runner when the shot is cancelled.
- `orvlet sound generate <dir> --route runner:<id>|local:tool:<id>` (`specs/sound-timeline.md`) runs
  an audio tool route for a sound project; a runner route needs `--accept-upload`.

## Verification

- `packages/services/test/mediaToolRoutes.row1565.test.ts`: route file rules, capabilities and
  availability, consent and upload scope, asynchronous follow and checked import, failures (exit code,
  wrong output type, removed folder), cancel on the runner, restart follow without a second start, a
  changed runner, hybrid stages, local tool routes and GenerateMedia music. The runner there is a
  stand-in whose `ssh` runs commands with the local `sh`.
- `tests/media-tool-routes-container.row1565.test.ts` (opt-in): a Linux container with its own sshd,
  reached only over SSH on 127.0.0.1 with a pinned host key, running the example tool's real models
  on CPU. The runner image is described by `tests/support/media-runner-image/Dockerfile` (with its
  resolved `pip-freeze.txt`); `ORVLET_TEST_MEDIA_T5_DIR` names the runner-side T5 v1.1 XXL folder
  (for example CogVideoX-2b's own `text_encoder`). The committed receipt of the 2026-10-24 run is
  `docs/parity-workstreams/receipts/1565-media-routes-container-20261024/`.
- `tests/media-tool-routes-local.row1565.test.ts` (opt-in, `ORVLET_TEST_MEDIA_LOCAL_PYTHON`): the same
  example tool as **local** tool routes on this Mac through the real Local Host media service, one
  per modality: procedural sound with a CC0 library (audio), ACE-Step 1.5 (music), FLUX.2 klein 4B
  (image) and CogVideoX-2b (video), each `succeeded` with a `local` route kind, no provider job, the
  artifact's type and the tool's licence in its provenance.

## Limits

- The runner is the user's machine: Orvlet does not provision it, install its tools or models, or
  measure its GPU. A route declares what its tool does; Orvlet checks only the outputs' type, count,
  size and integrity.
- A model's output quality is not judged by Orvlet. Listening to music and sound effects and watching
  generated video is the owner's review.

## Open image generator tool routes (row 2990)

Three dedicated `orvlet.media-tool/1` image wrappers live under `scripts/media-tools/` and are cataloged in `@orvlet/shared/media-tool-routes` (`OPEN_IMAGE_TOOL_ROUTES`):

| Route id | Label | Model | Engine | Licence | Size multiple / default | Default steps | Lane | Wrapper script |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `bonsai-image` | Bonsai Image ternary 4B (MLX 2-bit) | `prism-ml/bonsai-image-ternary-4B-mlx-2bit` | MLX (`BonsaiPipeline`, `--studio-dir` + `--model-dir`) | Apache-2.0 | 16 (`1024x1024`) | 4 | `standard` | `scripts/media-tools/orvlet_bonsai_image.py` |
| `glm-image` | GLM-Image (PyTorch MPS bf16) | `zai-org/GLM-Image` | PyTorch MPS / CPU (`GlmImagePipeline`, `--model-dir`) | MIT | 32 (`512x512`) | 30 | `exclusive` | `scripts/media-tools/orvlet_glm_image.py` |
| `hunyuan-image` | HunyuanImage 3.0 (hymlx MLX) | `tencent/HunyuanImage-3.0` | `hymlx` MLX (`tools/dream.py`, `--runner-dir` + `--model-dir`) | Tencent Hunyuan Community License | 16 (`1024x1024`) | 14 | `exclusive` | `scripts/media-tools/orvlet_hunyuan_image.py` |

- **Zero network surprises**: before importing any model package or spawning a child runner, each wrapper installs a Python audit + socket guard (`sys.addaudithook` covering `socket.connect` and `socket.getaddrinfo`, plus `socket.socket.connect` and `connect_ex` using `ipaddress`-validated loopback detection including IPv4-mapped IPv6 and rejecting empty/non-tuple addresses with `network-refused`), clears outbound proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and lowercase variants) and `NODE_OPTIONS`, and sets `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `DIFFUSERS_OFFLINE=1` and `HF_HUB_DISABLE_TELEMETRY=1` in both the parent process and any child environment. `orvlet_glm_image.py` passes `local_files_only=True` to `GlmImagePipeline.from_pretrained`, and `orvlet_hunyuan_image.py` canonicalizes `--model-dir` with `os.path.realpath`, applies a bounded subprocess timeout, and launches `tools/dream.py` through an isolated `-I` Python bootstrap that installs the socket/audit guard before running `runpy.run_path`.
- **Strict input validation**: each wrapper validates `contract == "orvlet.media-tool/1"`, `modality`/`kind` (`"image"` when present), non-empty `prompt`, empty `inputs` (`acceptsInputAssets: false`), integer `count` (`1..8`), `size` (`<width>x<height>`, integers in `256..2048` divisible by `16` for Bonsai/Hunyuan or `32` for GLM-Image), integer `steps` (`1..200`), integer `seed` (`0..2147483647`), finite `guidance` (`0..30`, forwarded in `orvlet_bonsai_image.py` when accepted by `inspect.signature(pipeline.generate_png)` and recorded in `report.json`), and the existence of `--model-dir` (plus `--studio-dir/backend/pipeline.py` for Bonsai and `--runner-dir/tools/dream.py` for Hunyuan) before loading heavy libraries. Validation or runtime errors write a structured `report.json` (`ok: false`, `errorCode`, `error`, `progress`), remove partial files in `out/`, and exit non-zero.
- **Deterministic seed propagation and verification**: for `count > 1`, image index `i` (`0..count-1`) is rendered with deterministic seed `seed + i` into `out/image-{i+1}-seed-{seed+i}.png`. When `settings.verifySeed` is `true`, seed `seed` is rendered a second time and compared by SHA-256 (`pngSha256` / `pixelSha256`), recording `seedReproducible` (`true` / `false`) in `report.json`.
- **Create-tab integration and offline verification**: Settings > Media > Create surfaces the open image generator route metadata (model repository, engine, execution lane, license disclosure, default size/steps placeholders, `count` clamped to `[1, capability.maxCount]`, and size-multiple validation before submission). `packages/services/test/mediaToolRoutes.row2990.test.ts` and `packages/ui/test/mediaCreateRoutes.row2990.test.tsx` verify all three routes offline end-to-end through `MediaCreationHost` and `MediaCreateTab` using deterministic stand-in modules without live multi-GB GPU inference.

## Document modality (row 2634)

A route may declare `modalities.document`. A document job takes one input page image (Create tab, "Page image", a PNG or JPEG in the
project) and an instruction, and the tool writes one Markdown file (`.md`, `text/markdown`) with the page's text, headings and
tables in reading order. The job, provenance, retention and history rules are the same as for the other modalities; the output is
retained in the project like an image. `packages/desktop/native/train-worker/orvlet_mlx_vision.py job-ocr` is the reference tool (OXR or Nemotron
Parse through mlx-vlm). The Create tab shows "Document to Markdown", hides size, seed and step fields, and prefills nothing: the
prompt is the instruction. Output files other than `.md` are refused for this modality.

## 3D model modality (row 2716)

A route may declare `modalities.model3d`. A 3D model job takes one input image of a single object (Create tab, "Object image",
a PNG, JPEG or WebP in the project; GenerateMedia `modality: "model3d"` with `reference_path`, which is required there) and
writes one standard binary little-endian 3D Gaussian Splatting PLY (`.ply`, `model/x-ply`: x y z, normals, f_dc_0..2, opacity,
scale_0..2, rot_0..3, y-up). Output files other than `.ply` are refused for this modality. The Create tab shows
"3D model (Gaussian splat)" with seed and step fields; `Model options` may pass `mode=real` (photos: looser crop) and
`gaussians=N` (32,768 to 1,048,576). The retained `.ply` opens in the preview pane's splat viewer (`packages/ui/src/lib/plySplat.ts`).

`scripts/media-tools/orvlet_media_tool.py model3d --model-dir <speridlabs--idol> --dinov3-dir <dinov3> --flux2-dir <FLUX.2-klein-4B>
[--idol-sdk <idol-sdk checkout>]` is the reference tool: the idol SDK (Apache-2.0) on PyTorch MPS, BiRefNet background removal,
50 Euler steps with guidance 3, 262,144 Gaussians by default. It needs `facebook/dinov3-vith16plus-pretrain-lvd1689m` (DINOv3
licence; gated on Hugging Face, so the user requests access and places the folder) and the FLUX.2 VAE, taken from the ungated
`black-forest-labs/FLUX.2-klein-4B` `vae/` folder (Apache-2.0) instead of the gated FLUX.2-dev one; idol loads that VAE in
bfloat16, and the klein file is published in bfloat16. `report.json` records the device, seed, steps, Gaussian count, the
predicted camera, load and generate seconds, the MPS driver peak and the SHA-256 of all three weight sets. The image the model saw
(background removed, cropped) stays in the job folder as `idol-input.png`. Only the splat is retained.

The local tool accepts exactly one readable PNG, JPEG or WebP of at most 40 megapixels. It validates the image before loading the model.
An invalid input or cancelled job publishes no artifact. The configured SDK rotates its Z-up scene to
`(x, -z, y)`. For Orvlet's Y-up preview the tool applies a half turn around X to the exported centres,
normals and orientations, preserving scale, colour and opacity. The report names the output convention.
The viewer keeps ordinary PLY axes unchanged. It samples up to 40,000 points, composites them back to
front on an opaque dark backdrop and sizes the backing canvas for the display. The discs approximate
Gaussians. The user can rotate and zoom. Check an asymmetric object for an upright front view.

The reference tool requires locally installed dependencies and models. It refuses outbound internet
socket connections made through Python during conversion. This check supplements offline model loading
and does not confine native code. Acceptance runs also restrict the converter's IP access at the OS level.

## FLUX.2 Klein Reference-Image and Img2Img Edit Pipeline (row 2591)

The service layer provides an offline FLUX.2 Klein reference-image and img2img edit route in
`packages/services/src/image/flux2KleinEdit.ts` backed by `packages/services/src/image/orvlet_flux2_klein_edit.py`
(isolated `-I` Python spawn, `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `DIFFUSERS_OFFLINE=1`,
`HF_HUB_DISABLE_TELEMETRY=1`, proxy/NODE_OPTIONS sanitization, `local_files_only=True`, and `sys.addaudithook` +
`ipaddress` loopback-only socket enforcement).

- **Inputs & Containment**: Accepts `referenceImagePath` (single reference) and/or `referenceImages` (ordered list),
  bounded `strength` (`(0, 1]`), `guidance` (`[0, 20]`), `steps`, `seed`, and `width`/`height` divisible by `16`.
  Reference image paths and output targets undergo `realpath` symlink containment validation against the allowed
  workspace root before spawning Python or opening files.
- **Model Capability Verification**: Inspects `model_index.json` and the loaded local pipeline (`Flux2KleinPipeline.__call__`
  signature or explicit edit capability metadata). If reference images are supplied for a model checkpoint whose
  local pipeline lacks image-conditioning/edit support, the worker fails immediately before generation with
  structured code `edit-unsupported-by-model` instead of silently ignoring reference images or hitting the network.
- **Step Cache Integration**: Optionally pairs with `ImageEditStepCache` (`specs/orvlet-engine-image-editing.md`) so
  repeated edits with identical prompt, seed, base/reference SHA-256 hashes, and edit parameters reuse cached steps/latents.
