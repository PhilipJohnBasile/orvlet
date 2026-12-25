/** "style, tone:-0.5": a stack as the presets editor writes it (weight 1 is left out). */
export function describeAdapterStack(
  stack: readonly { id: string; weight?: number | undefined }[],
): string {
  return stack
    .map((item) =>
      item.weight === undefined || item.weight === 1 ? item.id : `${item.id}:${item.weight}`,
    )
    .join(", ");
}

/**
 * The adapter field of the presets editor: one id is `adapter`; a list ("a, b:0.5") or one id with a
 * weight is `adapters`. Values the schema refuses are passed on so the form reports them.
 */
export function adapterFields(text: string): {
  adapter?: string;
  adapters?: { id: string; weight?: number }[];
} {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (!trimmed.includes(",") && !trimmed.includes(":")) return { adapter: trimmed };
  return {
    adapters: trimmed
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .map((part) => {
        const [id = "", weight] = part.split(":").map((piece) => piece.trim());
        return weight === undefined ? { id } : { id, weight: Number(weight) };
      }),
  };
}
