/**
 * English strings of model request controls and availability (specs/model-capability-lifecycle.md):
 * the model editor's validation messages. The editor's own labels are written in English in
 * `ProviderModelControlsFields.tsx`.
 */
const modelRequestControlsMessages: Record<string, string> = {
  "settings.modelProvider.modelMetadata.invalid.requestControls":
    "The request controls are invalid. Choose each value at most once.",
  "settings.modelProvider.modelMetadata.invalid.lifecycle":
    "An availability record is invalid. Use a real date such as 2026-11-01, an https:// source, a note of at most 500 characters, and one record per surface.",
};

export default modelRequestControlsMessages;
