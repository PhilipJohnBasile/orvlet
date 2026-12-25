# Model watch, October 2026 (rows 2714–2717)

Settings → Model library → Browse lists models from the owner's October 2026 open-model watch beside the large-model entries. Facts (licence, task, size) were read from each Hugging Face repository on 2026-10-31 and live in `packages/shared/src/model-watch-oct-2026.ts`; nothing reads the network at run time.

- **Unlimited-OCR-2** (`baidu/Unlimited-OCR-2`, MIT, 6.9 GB, document OCR). **idol** (`speridlabs/idol`, Apache-2.0, 3.1 GB, single image to 3D Gaussian splat). Each card shows licence, size, task and this Mac's fit verdict (`estimateLargeModelFit`).
- **MiniMax-H3** (`MiniMaxAI/MiniMax-H3`, 498 GB) with two adapters, **Pika-H3-Flex** (`Pika-Labs/Pika-H3-Flex`, image-to-video with audio) and **Open-H3-Regenerate-2K** (`Efficient-Large-Model/Open-H3-Regenerate-2K`, refinement). All three use the MiniMax H3 Community License. It is not a plain non-commercial licence: the card states what the published text says — a grant limited to the Applicable Territory (excludes the EU, UK, South Korea and the US), written authorization above 20 million US dollars of yearly revenue, a required "MiniMax H3" display, and an acceptable-use policy.
- An adapter whose base model is not in the models folder shows a refusal naming the base (`adapterRunDecision`); no run starts from any card.
- "In the models folder" is shown when a folder named like the repository (`owner--name` or `name`) is listed.
- The card distinguishes native support from a configured local tool. Unlimited-OCR-2 runs on the native engine. For idol, the owner configures the local `model3d` route with a Python environment, the idol SDK, DINOv3 and the FLUX.2 Klein VAE. The card points to Media → Create. Weights alone never grant permission to run a program. MiniMax-H3 has no bundled loader. Row 2715 covers recognition, licence terms and refusal when the base model is missing.

## Native routes (row 2714)

A watch model with an `engineRoute` becomes a Create-tab route once its weights are in the models folder (the engine's model list holds a folder named like the repository, `owner--name` or `name`). The Local Host adds the route (`packages/services/src/media-creation/watchModelRoutes.ts`): a local media tool route (`specs/media-tool-routes.md`) whose program is the bundled `orvlet-engine` executable Main passes to the Host, run as `orvlet-engine <command> --model <folder> --job <job folder>`. No Python, no network, nothing leaves the Mac. Without the executable the route is listed as unavailable with the reason. The card says "Ready" or how to place the weights.

- **Unlimited-OCR-2**: `Document parser: Unlimited-OCR-2 (native engine)`, modality `document`, one page image in, `page.md` out. The engine path is `specs/native-ocr-unlimited-row2412.md`, "Unlimited-OCR-2". The weights are the published folder as is (bf16 safetensors, `config.json`, `tokenizer.json`); the published Python files are not needed and never run.

## maya2-native speech (row 2717)

Settings → Voice shows a **maya2-native** card (`maya-research/maya2-native`, Apache-2.0, 5.1 GB; Assamese, Bengali, English, Gujarati, Hindi, Kannada, Malayalam, Marathi, Odia, Punjabi, Tamil, Telugu; streaming; voice cloning). Cloning is described as off until the user ticks a consent box carrying the same statement as voice profiles ("I am the speaker in this recording and I consent to Orvlet creating a synthetic voice from it on this Mac."); the tick is kept for the window only and nothing is recorded. The card says plainly that no engine route synthesises with this model yet (mlx-audio has no maya3 architecture; the architecture also needs the Mimi codec), so there is no synthesis test and the row stays Partial.
