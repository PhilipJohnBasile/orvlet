// Per-option previews of agent questions (specs/app-ui-refresh-2026-10.md §10, ledger row 1798):
// which preview the question panel shows for the highlighted option.
export interface PreviewableQuestion {
  multiSelect?: boolean | undefined;
  options: ReadonlyArray<{ value: string; preview?: string | undefined }>;
}

const MAX_PREVIEW_CHARS = 8_000;

/**
 * The preview of the highlighted option, else of the selected one. Previews belong to single-select
 * questions only, so a multi-select question never shows one. Long previews are cut.
 */
export function resolveElicitationOptionPreview(
  question: PreviewableQuestion | undefined,
  activeOptionIndex: number,
  selectedValues: readonly string[],
): string | null {
  if (!question || question.multiSelect) return null;
  const active = activeOptionIndex >= 0 ? question.options[activeOptionIndex] : undefined;
  const selected = question.options.find((option) => selectedValues.includes(option.value));
  const preview = (active ?? selected)?.preview?.trimEnd();
  if (!preview) return null;
  return preview.length > MAX_PREVIEW_CHARS ? `${preview.slice(0, MAX_PREVIEW_CHARS)}\n…` : preview;
}
