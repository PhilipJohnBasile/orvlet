# Spatial and temporal reference conditioning (row 1572)

Status: contract, validator, retained assets and compliance measurement are implemented. Local image
conditioning (edges, line art, depth, pose, inpaint mask) runs against the real Orvlet Engine, and the
contract admits every conditioned request of the Images panel and the GenerateImage tool. A local
video route (LTX-Video through a command route) takes a first frame, or a first and a last frame.
Subject references, motion presets and audiovisual conditioning have no runtime; see "Not
implemented".

This specification adds a model-capability contract in front of the existing local ControlNet
([row 1282](orvlet-engine-controlnet-row1282-v153.md)) and edit
([row 585](orvlet-engine-image-editing.md)) paths and in front of any future video route. It adds no
network call, model download, provider default or telemetry. Local and external routes are validated
the same way.

## Vocabulary

Control kinds: `pose`, `depth`, `edges`, `lineart`, `mask`, `subject-reference`, `first-frame`,
`last-frame`, `motion`, `audio`. Axes: spatial (pose, depth, edges, lineart, mask), reference
(subject-reference), temporal (first-frame, last-frame, motion), audiovisual (audio). Variants:
`generate`, `edit`, `inpaint`.

## Capability profile

A profile (`packages/shared/src/media-conditioning.ts`) is model-specific and states: route
(`local` or `external`), output (`image` or `video`), origin (`engine-catalog` or `declared`),
supported variants, size rules (side range, multiple, pixel cap or exact allowed sizes), maximum
duration, maximum controls per request, and per control kind: maximum count, accepted media types,
strength range, motion presets, required kinds, conflicting kinds and the variants it applies to.

- A kind absent from the profile is unsupported on that model.
- The local engine profile is derived from the engine's own catalog (`image-control-<type>`
  capabilities) by `localEngineImageProfile`. It states only what the engine implements: one
  ControlNet of canny, line art, depth or pose (an OpenPose ControlNet on disk) at strength 0 to 2, never combined with an edit, a mask only
  with a source image (`inpaint`), spatial references the same size as the output, sizes 256 to 2048
  in multiples of 8 up to 4.2 megapixels. A non-Stable-Diffusion family (for example FLUX) gets
  neither controls nor edits.
- An external or video profile is `declared`: it comes from a provider's published capability record
  or user configuration. Orvlet ships no vendor profile and does not infer capability from a model
  name. A declared profile proves what the provider says it accepts, nothing more.

## Request and validation

A request names the profile, variant, output size, optional duration, an optional source image and
an ordered `controls` array. `validateMediaConditioning` parses it with a strict runtime schema,
then reports every violation with a stable code and path, and coerces or drops nothing. Codes:
`unknown-profile`, `unsupported-variant`, `unsupported-size`, `unsupported-duration`,
`unsupported-control`, `control-variant-mismatch`, `too-many-controls`, `too-many-of-kind`,
`unsupported-media-type`, `missing-asset`, `unexpected-asset`, `missing-source`,
`unexpected-source`, `asset-dimension-mismatch`, `weight-out-of-range`, `unsupported-preset`,
`missing-required-control`, `conflicting-controls`, `position-out-of-range`, `missing-dimensions`,
`duplicate-asset`.

## Retained assets

`buildMediaConditioningManifest` records the validated request in order (the source first, then each
control with its ordinal, role, asset identity, strength, preset and position).
`retainMediaConditioning` (`packages/services/src/model-provider/mediaConditioningRetention.ts`)
writes each asset as `NN-role-<sha12>.<ext>` after checking its SHA-256 and size against the request,
and writes `manifest.json` last through a temporary file and rename, so a directory with a manifest is
complete. `verifyRetainedMediaConditioning` re-reads the files and fails on any hash change.
Retained directories are the caller's choice of location; the contract writes nothing by itself.
`verifyRetainedMediaConditioning` refuses a manifest whose file names leave the retained folder
(such as `../outside.bin`) without reading them, and reports an unreadable manifest as an error with
a message rather than a parse exception. A malformed request is refused with `malformed-request`.

## Where the contract runs

`packages/shared/src/media-conditioning-engine.ts` turns one engine image request into contract form:
facts from the engine's own catalog (`imageOptions.control` and `editing` of the chosen model, and the
`image-control-<type>` entries), the variant (`generate`, `edit` with a source, `inpaint` with a source
and mask), the size (the requested one, else the model's native size) and the assets (hash, size and
PNG dimensions). `admitImageConditioning` (`packages/services/src/model-provider/agentImageGeneration.ts`)
validates it and, after the engine returns an image, retains the ordered assets:

- **Images panel** (Main, `orvletEngineImages.ts`): a control image, canvas source or mask is checked
  before the engine starts; a refusal names each code. Retained under
  `<data>/engine/image-conditioning/<uuid>/`; the result carries `conditioning.manifestPath`.
- **GenerateImage** (Local Host): the same check on the agent's control, source or mask; retained
  under `<data>/media-conditioning/v1/<uuid>/`; the tool reports the manifest path.
- **Media creation jobs** (`specs/media-creation-jobs.md`): the engine image route sends a control
  image with the `controlType` setting; the engine validates it.

The engine still checks everything itself; the contract adds model-specific refusals with stable
codes (for example `asset-dimension-mismatch` when a control image is not the output size, which the
engine would otherwise silently resize) and the retained record.

## Availability is not compliance

`media-conditioning-compliance.ts` measures the delivered pixels. Thresholds are fixed constants
recorded with each verdict:

- edges, line art and depth: Canny-edge recall of the control image's own edges within 3 pixels at
  least 0.80, and at least 0.25 above an unconditioned output when one is supplied. Depth is judged
  by the structure of the depth map; it is not a depth estimate of the output.
- mask: mean absolute 8-bit difference outside the mask at most 6 and inside at least 12.
- first and last frame: PSNR of the delivered frame against its reference at least 30 dB
  (implemented and unit-tested on synthetic frames; no video runtime exists here to feed it).
- pose: `measurePoseCompliance` scores joints an independent pose estimator finds in the output
  against the control skeleton: PCK@0.1 (a joint counts within 10% of the longer image side) at least
  0.6, and at least 0.25 above an unconditioned output when one is supplied. Orvlet bundles no
  estimator; the acceptance fixture uses Apple Vision's on-device body-pose detector that ships with
  macOS (`tests/support/vision-body-pose.swift`). Without an estimator the verdict is `not-measured`.
- subject-reference, motion, audio: `not-measured`. No identity metric, optical-flow or audio-visual
  sync measure is bundled, so these never report `pass`.

## Executed

See `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1572/README.md` for the
exact commands and results.

## Video first and last frames

A video model the user installed runs as a movie command route (`specs/movie-projects.md`, "Command
routes"); media creation jobs offer it as `local:command:<id>`. The first input asset is the first
frame (`{reference}` in a `when: "reference"` group); a second input asset reaches a
`when: "second-reference"` group, the last frame. The example tool
`scripts/movie-routes/ltx-video-diffusers.py` uses LTX-Video's image-to-video pipeline for a first
frame, and its frame-conditioning pipeline (`LTXConditionPipeline`) for a first and last frame.
Delivered frames are measured with `measureFrameCompliance` (PSNR at least 30 dB against the
reference scaled to the clip). Acceptance: `tests/fixtures/media-conditioning-pose-video.row1572.ts`.

## Not implemented

- Subject-reference and motion-preset controls, and audiovisual conditioning: no local model here
  takes them, and an external route needs an account the owner holds. The contract validates a
  declared video profile with them in unit tests only.
- Pose estimation inside Orvlet: the pose measurement takes an estimator's joints; Orvlet ships none.
- A declared capability profile for the LTX command route (its limits come from the route file).
