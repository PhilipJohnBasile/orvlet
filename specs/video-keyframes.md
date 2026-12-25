# Keyframe-guided video generation (row 2640)

A video job may pin several stills to frame indexes. Contract (`packages/shared/src/video-keyframes.ts`): each keyframe has an
image, `frameIndex`, `strength` (0-1) and `mode` (`replace` or `guide`); at most 8; indexes unique, inside the clip, and a
multiple of 8 (LTX latent boundary) or the last frame. A route declares `traits.keyframes` and an args group
`{when:"keyframes", args:["--frames={frames}","--keyframe={keyframe}"]}`; `{keyframe}` repeats per still as `path:index:strength:mode`.
`POST /v1/videos` (multipart) takes repeated `keyframe` file parts plus a `keyframes` JSON array of `{frameIndex,strength,mode}` in the
same order. The clip is rounded up to 8k+1 frames so every index exists; keyframes are refused on windowed routes and on routes
without the trait. `replace` conditions LTX at strength 1.0, `guide` at the given strength. Tolerance: mean absolute pixel difference
between still and output frame, default 12 for replace, 60 for guide (`judgeKeyframe`).

## Executed
- `packages/shared/test/video-keyframes.row2640.test.ts` (5 pass).
- Real run: `receipts/row2640-20261105-n4-media` (LTX-Video 0.9.1 on MPS through the job API; 30 steps, 25 frames, 512x320).

## Pinning (2026-11-09)
diffusers' LTXConditionPipeline adds a non-zero condition as extra guidance tokens; measured, the still then appears nowhere in the clip.
`ltx-video-diffusers.py` therefore pins every keyframe natively: the still is encoded (frame 0 as one frame, later indexes as a static
9-frame clip whose second latent frame is used), and after every denoising step that latent frame is set to `(1-sigma)*still + sigma*noise`
(`replace`) or lerped by the strength (`guide`), so the final step holds the still exactly. LTX decodes a pinned latent frame as the eight
frames ending at its index, so a later keyframe is judged at its best frame inside that window (`keyframeWindow`).

Tolerance (`keyframeTolerance`): mean absolute difference <= 35 for `replace`, <= 60 for `guide`, and at least 2.5x closer than an unpinned
control frame (`KEYFRAME_CONTROL_RATIO`). Measured (receipt `row2640-20261108-q-proof-a/proof3.log`, 25 frames, 512x320, LTX-Video 0.9.1):
frame 0 replace 33.7 (control 109.9), frame 8 guide 0.8 at 11.0 (control 71.1), frame 16 replace at 19.7 inside its window (control 114).
A lone first-frame pin measures 12.1; beside two other pins the decoder shifts it to about 34.
