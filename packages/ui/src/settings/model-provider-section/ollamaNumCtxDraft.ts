/** Empty input means Ollama's default; nonempty input must be a positive safe integer. */
export function parseOllamaNumCtxDraft(value: string | undefined): number | null | undefined {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return undefined;
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
