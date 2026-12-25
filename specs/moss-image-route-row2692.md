# MOSS-Image local route: colour depth and long-prompt RoPE scaling (row 2692)

Extends the media tool contract (`specs/media-tool-routes.md`, `scripts/media-tools/orvlet_media_tool.py image`).
The MOSS path of `scripts/media-tools/orvlet_mlx_image.py` (MFLUX MLX port of OpenMOSS-Team/MOSS-Image-SFT or -Base, Apache-2.0)
runs the model on this Mac offline from the user's folder (`specs/mlx-image-families-row2628.md`).

Request settings (all optional, validated, and echoed in `report.json`, which is the image's run metadata):

- `colorDepth` 8 (default) or 16. 16 decodes the VAE output as float and writes a 16-bit RGB PNG with no
  intermediate 8-bit quantisation.
- `ropeScaling` `none` (default), `linear` or `ntk`, with `ropeTrainedTokens` (default 1024, 64–4096). The text
  tokens occupy the second rotary axis at positions 0..n-1. For a prompt longer than `ropeTrainedTokens`, `linear`
  squeezes the text positions by trained/n (position interpolation) and `ntk` raises the rotary base by
  (n/trained)^(d/(d-2)). Prompts at or below the trained length are untouched. This is Orvlet's own scaling hook on
  the pipeline's RoPE; it is not part of the upstream release and its effect on quality is not claimed beyond the
  recorded runs.
- Report keys: `colorDepth`, `ropeScaling {mode, trainedTokens, promptTokens, textPositionScale}`, `family`, seed,
  steps, guidance, size, files, weights digest.

Limits: the stock MFLUX MOSS port decodes prompts of about 300 tokens and longer to an all-black image (reproduced with `mflux-generate-moss-image`, 8-bit and unquantised), so scaling is proven on a 184-token prompt with a 64-token trained length.
