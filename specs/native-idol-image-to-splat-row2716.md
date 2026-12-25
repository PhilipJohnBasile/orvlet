# Native idol: one photo to 3D Gaussians (row 2716)

Status: in progress. The engine port is being built in steps; this spec states the intended behaviour and what
each step proves. Receipts: `docs/parity-workstreams/receipts/row2716-20261109-o-media/`.

## Model

`speridlabs/idol` (Apache-2.0, revision 2731c229) publishes four weight files and `config.json`:

- `denoiser.safetensors`: a rectified-flow transformer over an object latent of 8192 tokens x 16 channels plus one
  camera token (5 values), conditioned on image tokens. 24 joint blocks, 2 refiner blocks per stream, width 1024,
  16 heads of 64, learned rotary positions (RePo: each token predicts a 3D offset per head, turned into angles over
  three frequency groups of 10, 10 and 12 pairs).
- `decoder.safetensors`: the octree decoder, which descends an octree to level 8 and splits a point budget among
  each cell's 8 children (systematic resampling of its softmax) to place anchor points.
- `decoder_gs.safetensors`: the Gaussian decoder, which turns each anchor into 32 Gaussians (offset, colour,
  scale, rotation, opacity).
- `birefnet.safetensors`: BiRefNet (Swin-L backbone, deformable-convolution decoder) for background removal.

The image condition comes from two encoders the folder does not include:

- DINOv3 ViT-H+/16 (`facebook/dinov3-vith16plus-pretrain-lvd1689m`): 32 layers, width 1280, 20 heads, gated SiLU
  MLP, 4 register tokens, 2D rotary positions on patch tokens. **Gated**: Meta's licence needs a manual approval on
  Hugging Face, so only the owner can obtain it. No mirror or re-upload is used.
- The FLUX.2 VAE encoder. idol names `black-forest-labs/FLUX.2-dev` (gated by click-through). The engine already
  ships the FLUX.2 Klein VAE (`black-forest-labs/FLUX.2-klein-4B`, Apache-2.0, ungated); whether its tensors equal
  the FLUX.2-dev VAE is not established, so the engine uses the Klein VAE only when the owner has not placed the
  FLUX.2-dev VAE, and says so in the job report.

## Pipeline (reference: the idol SDK, Apache-2.0)

1. Preprocess: resize the short side to 1024 (Lanczos), predict alpha with BiRefNet unless the image has a real
   alpha channel, erode the alpha by 1 px, crop a square of side 1.2 (synthetic) or 1.7 (photo) times the object's
   bounding box, resize to 1024 (Lanczos), composite on black.
2. Condition: DINOv3 tokens of the ImageNet-normalised image (CLS, 4 registers, 64x64 patches = 4101 tokens,
   then an affine-free LayerNorm) and FLUX.2 VAE tokens (posterior sample, 2x2 patches = 128 channels at 64x64,
   BatchNorm-normalised, 5 zero tokens in front so both streams have 4101 tokens).
3. Sample: 50 Euler steps from t = 1 to 0 on the grid t' = 3t / (1 + 2t), classifier-free guidance 3 against a
   zero condition, seeded Gaussian noise for the latent and the camera token.
4. Decode: the octree decoder places `num_gaussians / 32` anchors (default 262,144 Gaussians), the Gaussian decoder
   turns each into 32 Gaussians; activations as the reference (`softplus` scales with a 0.0009 filter, normalised
   quaternions, sigmoid opacity).
5. Output: a standard 3D Gaussian Splatting PLY (binary little endian; x y z, normals, f_dc_0..2, opacity,
   scale_0..2, rot_0..3), turned from z-up to y-up as the reference writes it, plus the predicted camera.

The denoiser and decoder blocks compute in float16 like the reference (its block linears are converted to half);
the RePo, embedder and output layers stay float32.

## Proofs

Each module is compared with the idol SDK's own PyTorch module on fixed inputs (`idol_reference.py`): one denoiser
velocity at a fixed time with a fixed random condition, the octree decoder's logits and the Gaussian decoder's
outputs and activated Gaussians from the published weights. DINOv3 is compared with transformers' `DINOv3ViTModel`
using random weights of the ViT-H+/16 shape (the architecture, not the gated checkpoint). BiRefNet and the
preprocessing are compared with the SDK on the fixture photo.

## Owner step

Request and receive access to `facebook/dinov3-vith16plus-pretrain-lvd1689m`, then place the folder in the models
folder as `facebook--dinov3-vith16plus-pretrain-lvd1689m`. Until then a photo cannot be converted: the engine
refuses with that instruction instead of producing a splat from a wrong condition. (Done for this Mac on 2026-12-11:
the owner's account was granted access and the folder is in the models folder.)

## Media tool route (shipped path, 2026-12-11)

The Swift port is unfinished. The supported path requires an explicitly configured local `model3d` media tool route
(`specs/media-tool-routes.md`, "3D model modality"): `scripts/media-tools/orvlet_media_tool.py model3d` runs the idol SDK on
PyTorch MPS in the user's Python environment, the media job service retains the `.ply`, and the preview pane opens it.

## Managed Offline Python/TS IDOL `.splat` and `.ply` Pipeline (row 2716)

Separate from the Create tab and the planned Swift implementation, `packages/services/src/media/` contains an offline image-to-3D
Gaussian service (`idolSplatService.ts`, `splatFormat.ts`, and `orvlet_idol_splat_worker.py`):

- **Symlink Containment & Offline Guard**: Both TypeScript and Python enforce `realpath` containment against the allowed
  workspace root for the input image and output file (refusing symlinks that escape), spawn with `python -I`, clear
  proxies/`NODE_OPTIONS`, set `HF_HUB_OFFLINE=1` / `TRANSFORMERS_OFFLINE=1`, and install `sys.addaudithook` +
  `ipaddress` loopback-only socket blocking.
- **Checkpoint & Missing-Dependency Diagnostics**: Validates the local `speridlabs--idol` directory (`config.json`,
  `birefnet.safetensors`, `decoder.safetensors`, `decoder_gs.safetensors`, `denoiser.safetensors`). If required local
  encoders (`dinov3`) or Python geometry extensions (`pytorch3d`, `gsplat`) are absent in the selected environment, the
  worker exits cleanly with structured missing-dependency metadata naming the exact missing items instead of attempting
  network downloads or producing invalid geometry.
- **Standard `.splat` and `.ply` Output Verification**: Emits either standard 32-byte binary `.splat` records
  (`float32[3] xyz`, `float32[3] scale`, `uint8[4] rgba`, `uint8[4] quaternion`) or binary little-endian 3DGS `.ply`
  files validated against `@orvlet/shared/splat-ply`, returning verified metadata (`gaussianCount`, `bounds`, `modelId`,
  `format`, `sha256`).
