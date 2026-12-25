# Document parsers in the model library (row 2634)

Extends `specs/media-tool-routes.md` ("Document modality"). The Models > Library tab lists local document-parsing models
next to the other models, installs them, and offers them as the routes of Settings > Media > Create > Document to Markdown.

- **Catalog** (`packages/shared/src/document-parser-models.ts`, pure): OXR-1.0 (SoMark, MLX 8-bit,
  `bxespinozar/OXR-1.0-mlx-8bit`) and Nemotron 3.5 Parse (MLX 4-bit, `geoHeil/Nemotron-3.5-Parse-MLX-4bit`), each with size,
  licence and a note. A parser is *installed* when the engine's model list holds a model whose `repository` is the catalog's
  repository (the engine records the repository of every Hub download).
- **Library card** "Document parsers": one row per catalog entry with size, licence, a fit badge for this Mac, the state
  (not installed / installed) and an **Install** button that starts the engine's normal Hub download of that repository
  (`startOrvletEngineDownload`; the licence is shown before the click). Nothing is downloaded by listing.
- **Routes**: the Local Host adds one local tool route per installed parser to the Create tab's route list
  (`Document parser: <name> (model library)`, modality `document`), running `orvlet_mlx_vision.py job-ocr --model <folder>`
  with the **Python add-on's interpreter** (`{dataRoot}/training/addon.json`, `specs/train-and-export.md`, "Python add-on") and the
  tool bundled in `resources/train-worker/orvlet_mlx_vision.py` (Main passes that folder to the Host as `ORVLET_TRAIN_WORKER_DIR`).
  `ORVLET_DOCUMENT_PARSER_PYTHON` and `ORVLET_DOCUMENT_PARSER_TOOL` are overrides only. A route is unavailable, with the reason, when
  no interpreter is chosen or the tool is missing.
- **Runtime check**: the card shows the add-on interpreter and what it lacks (`assessPythonProbe(...).documentParsing`: mlx, mlx-vlm
  >= 0.7.12 and transformers). When it cannot run the parsers the card names the missing or too-old package and offers
  **Install into the Python add-on**: after a confirmation listing the package count and installed size, Main creates Orvlet's
  managed environment (`createEnvironment` with `includeDocumentParsers`: `DOCUMENT_PARSER_ADDON_PACKAGES`, mlx-vlm 0.7.12 and its
  closure, pinned, `--no-deps`, a base Python >= 3.12) and saves it as the add-on. Nothing is installed without that approval.
  Routes declared in the user's route file are unchanged and still listed.
- **Speech models catalog (rows 2415, 2923, 2991)**: `SPEECH_MODEL_CATALOG` (`packages/shared/src/document-parser-models.ts`) also lists
  open local TTS and ASR models: Kokoro 82M, Dia 1.6B, Maya 2 Native (`maya-research/maya2-native`, Apache-2.0), VoxCPM2 4-bit
  (`mlx-community/VoxCPM2-4bit`, Apache-2.0), Zonos 2 (`mlx-community/Zyphra-ZONOS2`, Apache-2.0), Fish Audio S2 Pro 8-bit
  (`mlx-community/fish-audio-s2-pro-8bit`, Fish Audio Research License), IndexTTS (`mlx-community/IndexTTS`, Apache-2.0,
  reference-conditioned), IndexTTS2 (`mlx-community/index-tts2-mlx`, bilibili Model Use License Agreement, reference-conditioned),
  Granite-Speech 5.0 470M TurboCTC (`ibm-granite/granite-speech-5.0-470m-turboctc`, Apache-2.0, ASR), Gradium Phonon 2
  (`mlx-community/Phonon-2`, CC-BY-4.0, ASR), Ming 3.0 ASR tiny 4-bit (`mlx-community/Ming-3.0-asr-tiny-4bit`, Apache-2.0, ASR),
  plus the gated official Sesame CSM and Orpheus entries. Every speech model row shows a pre-download license disclosure (repository,
  download size, license name, category, and terms summary) and requires explicit user confirmation before any Hub weights download
  starts. Zero-shot TTS checkpoints installed in the models folder become `Speech voice: <name> (model library)` routes in
  Settings > Media > Create; reference-conditioned checkpoints (`IndexTTS`, `IndexTTS2`) are listed as unavailable in zero-shot
  Create with an explicit reason pointing to consented voice profiles / designed voices in Settings > Voice and `orvlet speech say`.
- Not claimed: the app does not bundle the Python runtime; it reports when it is missing. PDFs are parsed as page images.
