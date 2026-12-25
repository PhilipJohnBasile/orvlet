# Prompt Enhance for image, video and 3D prompts (row 2646)

## Behavior

Next to the prompt field of the Images panel, the 3D panel and the video shot form (Settings → Media → Create,
kind Video; the same control appears for Image), an **Enhance**
button rewrites the user's short idea into a detailed generation prompt with a local chat model.
Nothing is generated and the prompt field is not changed by Enhance itself: the rewritten prompt is
shown in a review box under the field with the original kept, and the user chooses **Use rewritten
prompt** (replaces the field text; one undo is to retype, the original stays visible until then) or
**Dismiss**. Enhance sends no prompt to any service other than the local Orvlet Engine on this Mac.

For the Images panel a **Also write a scene layout** option asks the model for a layout of up to
eight named boxes (`x`, `y`, `width`, `height`, each 0 to 1, origin top left) for layout-driven image
models. The layout is shown as a list in the same review box and can be copied as JSON. If the model's
layout is malformed the rewritten prompt is still offered and the box says the layout could not be
read; no layout is invented.

The model is a local chat model the engine lists (capability `chat`), chosen in a small selector
inside the review control (first model by default). Without a listed model Enhance is disabled with a
sentence saying to add one in the Library. The control is hidden on hosts without the desktop
platform operation.

## Ownership and path

- `packages/shared/src/prompt-enhance.ts`: pure request/result schemas, the per-kind system
  prompts, and the answer parser (strips `<think>` blocks, code fences and "Prompt:" labels, bounds
  length, validates layout). No I/O.
- `packages/services/src/model-provider/orvletEnginePromptEnhance.ts`: `enhancePromptModels` and
  `enhancePrompt` on `OrvletEngineMediaService`, calling the engine's `POST /v1/chat/completions`
  once (non-streaming, temperature 0.7, thinking off). No retries.
- Main: `orvletEnginePromptEnhance.ts` registers `PlatformChannels.EnginePromptEnhance`; one
  enhance per window at a time; cancelled when the window is destroyed.
- UI: `PromptEnhanceControl.tsx` calls `IPlatformService.enginePromptEnhance`; it never imports
  services. It is mounted by `ImagesTab`, `Scenes3dTab` and `MediaCreateTab` (image and video kinds).

## Failure behavior

Empty or over-long prompt, no model, engine unavailable, empty model answer: a plain English error in
the review box; the field is untouched. A second request in the same window is refused.

## Verification

Executed: see `docs/parity-workstreams/receipts/w43-20261030/row2646/README.md`.
Not run: video generation itself (Enhance only rewrites the prompt; the fixture declares a local video route to
show the form and never creates a job).
