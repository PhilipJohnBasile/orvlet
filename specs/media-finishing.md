# Media restoration, upscaling and finishing

Parity ledger row 1573. Orvlet finishes a user-supplied image or video clip with local FFmpeg
filters, or with an external tool the user explicitly selects, without ever changing the source,
and verifies the export before reporting success.

## Scope

- **Inputs:** one image (PNG, JPEG, WebP, BMP, TIFF) or one video container FFmpeg can probe.
  Audio-only inputs support only audio finishing.
- **Operations** (validated with zod, applied in the order given):
  - `spatial-upscale`: `factor` 2 to 4 or explicit `width`/`height`, `lanczos` or `bicubic`.
  - `denoise`: `light`, `medium` or `strong` (`hqdn3d`).
  - `sharpen`: `amount` 0 to 2 (`unsharp`).
  - `color`: `brightness`, `contrast`, `saturation`, `gamma` (`eq`).
  - `frame-interpolate`: target `fps` up to 120, `blend` (`framerate`) or `motion` (`minterpolate`
    motion-compensated). Video only.
  - `audio-finish`: EBU R128 loudness target (`loudnorm`) and optional high-pass. Needs an audio
    stream.
- An operation the input cannot take (interpolation on an image, audio on a silent clip) refuses
  the whole job with the reason before anything is written.
  - `learned-upscale`: `scale` 2, 3 or 4 through a **model route** (below). Image or video.
- **Routes:** `local` (the FFmpeg binary found on `PATH` or given explicitly), `external`: an
  executable the user names, with an argument template containing `{input}` and `{output}`, and
  `model` (below). A route other than `local` is never chosen automatically, is run with an argument
  array (no shell), and is recorded by absolute path and reported version. A hybrid job is simply a
  chain of jobs.

## Model routes (learned restoration and super-resolution)

A model route runs a learned model the user installed, through a tool the user installed:

```json
{ "kind": "model", "id": "real-esrgan-x4plus", "label": "Real-ESRGAN x4plus (local)",
  "executable": "/abs/venv/bin/python",
  "args": ["/abs/scripts/media-routes/realesrgan-upscale.py", "--weights=/abs/RealESRGAN_x4plus.pth",
           "--input={input}", "--output={output}", "--scale={scale}"],
  "model": { "id": "xinntao/Real-ESRGAN/RealESRGAN_x4plus", "weights": "/abs/RealESRGAN_x4plus.pth",
             "weightsSha256": "<64 hex>", "license": "BSD-3-Clause" },
  "scales": [2, 3, 4], "timeoutSeconds": 3600 }
```

- It takes exactly one operation, `learned-upscale` with a `scale` the route lists; anything else is
  refused before a process starts (`local` refuses `learned-upscale`). Chain jobs for more steps.
- Before running, Orvlet hashes the weights file and refuses the job when it differs from
  `weightsSha256`, so the manifest's model identity is the file that ran. The manifest records the
  route kind `model`, the model id, weights path, SHA-256 and licence.
- The tool runs in its own process group with no shell; Cancel or the timeout stops the whole group
  (SIGTERM, then SIGKILL after 5 s), the partial output is removed and the job reports `canceled`.
- The export is validated like any other (kind, dimensions = source × scale, duration, frame rate,
  A/V sync, SSIM back to the source, scene cuts); codec checks apply only to the local route.
- Learned super-resolution synthesizes detail: `generatedDetail: true` with the statement above.
- `scripts/media-routes/realesrgan-upscale.py` is an example tool (the published Real-ESRGAN x4plus
  RRDBNet on PyTorch MPS; video frames through FFmpeg with the source audio copied). It is not part
  of Orvlet's runtime; Orvlet installs no package and downloads no model.
- Model routes are declared in `<data>/media-routes/v1/finishing-routes.json` as
  `{ "schema": 1, "routes": [ ... ] }`, read on every call; a bad file offers no model routes and
  is reported, never rewritten.

## Local Host service (`IMediaFinishingService`, channel `mediaFinishing`)

The Local Host that owns the project runs finishing jobs for it
(`packages/services/src/media-finishing/finishingHost.ts`); the renderer reaches it through the
workspace services, like media creation jobs. A remote identity is refused except on that remote
workspace's own Host (`ownsRemoteWorkspaces`).

- `listRoutes({ workspace })`: the local FFmpeg route (available when `ffmpeg` and `ffprobe` run)
  and the declared model routes (available when the executable and weights exist).
- `start({ workspace, sourcePath, operations, routeId })`: `sourcePath` is relative to the project and
  must resolve (after symlinks) inside it; the export goes next to the source. Returns a job id at
  once; `status({ workspace, jobId })` reports `running`, `succeeded` (with the manifest and
  validation), `failed` (stage and message) or `canceled`. `cancel` stops a running job.
- `history({ workspace, folder })` lists `finishing-history.json` of a project folder;
  `verify({ workspace, manifestPath })` re-checks an export (`intact`, `export-changed`, ...).
- Job status is kept in memory for the Host's lifetime; the export, manifest and history files are
  the durable record. A job running when the Host stops publishes nothing: the Host stops its
  process group, and an export is renamed into place only after validation.

## Settings → Media → Finish

Source path, the operations (each with its parameters, in order), the route, Run and Cancel, the
result (output path, size, checks, SSIM, warnings and the generated-detail statement), and the
folder's history with Verify.

## Non-destructive output

- The source is only read. Its SHA-256 and size are taken before and after the job; a change fails
  the job.
- The export is written to a temporary name, validated, then renamed to
  `<name>.finished.<ext>` next to a `<name>.finished.json` manifest. An existing export is never
  overwritten: the next one is `.finished-2`, and so on.
- The manifest records: schema version, job id, parent job id (when the source is itself a previous
  export, found by its hash in the history file), route and tool version, the exact operation list,
  the FFmpeg argument array, source and output path/hash/size/probe, validation results, warnings,
  and the generated-detail statement.
- `finishing-history.json` in the output folder is an append-only list of job summaries, so a chain
  of edits (original, finished, finished again) can be listed and any step reverted by selecting
  its source. Reverting never deletes an export.

Frame interpolation pads the tail by cloning the last frame and trims to the source duration;
without this FFmpeg's interpolators drop the final frames and shorten the clip (observed: 2.000 s
became 1.875 s).

## Validation (every export)

1. Probe the output: container, video/audio codec, width, height, frame rate, frame count, duration.
2. Expected size from the operations; expected frame rate for interpolation; expected container and
   codecs (`mp4` H.264/AAC for video, `png` for images, `m4a`/AAC for audio).
3. Timing: output duration within 1 frame (or 50 ms) of the source for video and audio; with
   `frame-interpolate`, the frame count within 2% of `duration * fps`; an audio/video duration
   difference above 100 ms is a failure.
4. Fidelity to the source: SSIM of the output scaled back to source size against the source. A
   score below 0.90 adds a warning that the content changed substantially.
5. Interpolation artifacts: scene cuts in the source (`scene > 0.4`) are counted; with motion
   interpolation each cut adds a warning that blended or warped frames are likely there.
6. Unsupported codecs or containers, an unreadable output, zero streams and a failed process are
   job failures; the temporary output is removed.

## Honest labeling

Upscaling, denoising, sharpening and interpolation synthesize pixels and frames. Every manifest
and result carries `generatedDetail: true` for these operations and the statement: "Pixels or
frames added by this job are computed from the source; they are not recovered facts and may differ
from the real scene." Orvlet never describes the result as restored original detail. Colour and
audio-only operations carry `generatedDetail: false`.

## Reopen

`verifyFinishedExport(manifestPath)` re-hashes the export and the source it names, re-probes the
export and reports `intact`, `export-changed`, `source-changed` or `source-missing` without
modifying anything.

## Out of scope here

Learned restoration other than super-resolution (face restoration, deblurring, learned frame
interpolation) has no route yet. No live capture is used. No network access.
Implementation: `packages/services/src/media-finishing/`; acceptance:
`packages/services/test/mediaFinishing.row1573.test.ts` and
`packages/services/src/media-finishing/cli.ts`.
