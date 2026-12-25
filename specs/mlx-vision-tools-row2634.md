# Local MLX vision tools (rows 2634, 2635, 2636, 2989, 2412)

`packages/desktop/native/train-worker/orvlet_mlx_vision.py` runs mlx-vlm (MIT, MLX) offline on a user-chosen model folder and prints one JSON object.
- `describe`: a vision-language or OCR model answers a prompt about one image at temperature 0 (document parsing to Markdown
  with OXR or Nemotron 3.5 Parse; chat on a fixed image for InternVL3, GLM-4.6V-Flash, DeepSeek-OCR). Reports load seconds,
  prefill and decode tokens per second and peak memory.
- `detect`: SAM 3 (text-prompted masks) or RF-DETR (COCO boxes, optional masks) draws an overlay PNG with labels and scores.
- `embed`: EmbeddingGemma 2 embeds texts and images into one space and ranks images for a text query.
Fixtures are synthetic (`scripts/media-tools/make_vision_fixtures.py`): a document page with a known reading order, a canvas
with a red circle, a blue square and a green triangle, and four coloured scenes.
Weights live outside the repository; nothing is downloaded by the tool (`HF_HUB_OFFLINE=1`).

## Model Library surface (row 2635)

Settings → Model library → Browse → Curated (`Document, Vision & Speech`) displays `VisionDetectionCard`:
- Lists local **RF-DETR Detection (Base)** and **RF-DETR Segmentation (Small)** (Apache-2.0) with COCO box/mask capabilities and a direct **Open in Media → Create** action (`setPendingSettingsSectionIntent("media")`) that opens Settings → Media → Create where local RF-DETR routes execute and return labeled overlay PNGs.
- Lists **SAM 3 (`mlx-vlm`)** with an explicit **Upstream conversion pending** status noting that `mlx-vlm` SAM 3 conversion currently returns zero detections upstream and is not claimed as working until upstream fixes it.

## Verification
- Unit: `packages/ui/test/visionDetectionLibraryCard.row2635.test.tsx`.
- Live local RF-DETR detection/segmentation overlays & SAM 3 upstream receipt: `docs/parity-workstreams/receipts/row2635-20261105-n4b-media/`.
- Live signed `/Applications/Orvlet.app` navigation check: `docs/parity-workstreams/receipts/council-20261123/round15/v1338-sweep/`.
