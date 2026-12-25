# Local MLX image engine: more families (rows 2628, 2603)

`scripts/media-tools/orvlet_mlx_image.py` is a media tool (contract `orvlet.media-tool/1`, `specs/media-tool-routes.md`) that
runs MFLUX (MIT, MLX) on this Mac. A local tool route points it at one family and a user-chosen model folder:
`[python, -I, tool, --family F, --model-dir FOLDER, --quantize 3|4|5|6|8]`.

Families: `moss-image-sft`, `moss-image-base`, `flux3-image-klein`, `z-image-turbo`, `krea2`, `fibo2`, `anima`, `iris-3b`,
`ming-image-design`. A folder is loaded offline (`HF_HUB_OFFLINE=1`); the tool downloads nothing when `--model-dir` is given.
Settings (Settings > Media > Create fields and the "Model options" box, `name=value, ...`): size, steps, seed, guidance,
`quantizeBits`; for MOSS-Image `colorDepth` 8|16, `ropeScaling` none|linear|ntk, `ropeTrainedTokens` (see
`specs/moss-image-route-row2692.md`). `report.json` (the run metadata) records family, seed, steps, size, quantisation, weights digest,
generate seconds and MLX peak memory.

Limits: FIBO 2 and the official FLUX.3 klein repository are gated on Hugging Face; the FLUX.3 run uses the ungated
unsloth copy of the same weights (FLUX Kommunity licence, shown before use). The stock MFLUX MOSS port renders prompts of about
300 tokens and longer as black images. Bounding boxes, multi-reference editing and 4K fit checks (row 2600) are not part of this tool.
Dedicated `orvlet.media-tool/1` wrappers for Bonsai Image ternary 4B (`scripts/media-tools/orvlet_bonsai_image.py`), GLM-Image
(`scripts/media-tools/orvlet_glm_image.py`) and HunyuanImage 3.0 (`scripts/media-tools/orvlet_hunyuan_image.py`) are documented in
`specs/media-tool-routes.md` ("Open image generator tool routes (row 2990)").
