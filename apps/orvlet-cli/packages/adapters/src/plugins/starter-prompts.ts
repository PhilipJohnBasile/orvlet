// Starter prompts of a plugin manifest (specs/plugin-starter-prompts.md): plain text from the local
// plugin files, bounded and never interpreted.

export const PLUGIN_STARTER_PROMPT_MAX_COUNT = 6;
export const PLUGIN_STARTER_PROMPT_MAX_CHARS = 300;

/** Any C0/C1 control character, line breaks included. */
function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** The valid entries of `starterPrompts`, in order, at most six; undefined when none are valid. */
export function normalizePluginStarterPrompts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const prompts: string[] = [];
  for (const entry of value) {
    if (prompts.length >= PLUGIN_STARTER_PROMPT_MAX_COUNT) break;
    if (typeof entry !== "string") continue;
    const text = entry.trim();
    if (!text || text.length > PLUGIN_STARTER_PROMPT_MAX_CHARS || hasControlCharacter(text)) continue;
    if (!prompts.includes(text)) prompts.push(text);
  }
  return prompts.length > 0 ? prompts : undefined;
}
