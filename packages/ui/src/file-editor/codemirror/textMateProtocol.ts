// Renderer ↔ TextMate worker messages (specs/file-editor.md, "Installed TextMate grammars"). Both
// directions are validated at runtime; an invalid message is dropped.
import { z } from "zod";
import { SYNTAX_FAMILIES, textMateGrammarSchema } from "@orvlet/shared/editor-addons";

const requestSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("load"), grammar: textMateGrammarSchema }),
  z.strictObject({ type: z.literal("tokenize"), version: z.number().int().nonnegative(), text: z.string() }),
]);
export type TextMateRequest = z.infer<typeof requestSchema>;

const responseSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("loaded") }),
  z.strictObject({
    type: z.literal("tokens"),
    version: z.number().int().nonnegative(),
    spans: z.array(z.number().int().nonnegative()).refine((spans) => spans.length % 3 === 0),
  }),
  z.strictObject({ type: z.literal("failed"), message: z.string().max(500) }),
]);
export type TextMateResponse = z.infer<typeof responseSchema>;

export function parseTextMateRequest(value: unknown): TextMateRequest | null {
  const parsed = requestSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseTextMateResponse(value: unknown): TextMateResponse | null {
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success) return null;
  if (parsed.data.type === "tokens") {
    const spans = parsed.data.spans;
    for (let index = 2; index < spans.length; index += 3) if (spans[index]! >= SYNTAX_FAMILIES.length) return null;
  }
  return parsed.data;
}
