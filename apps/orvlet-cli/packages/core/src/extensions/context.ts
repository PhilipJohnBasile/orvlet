// Extension context providers (specs/extensions.md, `registerContextProvider`): called once when
// the task's context is built, capped per provider and in total, and added to the user-context
// message after the workspace instructions. Minimal sends none.
import type { ContextSection } from "../context/types.js";
import { estimateTokens } from "../context/utils.js";
import type { RuntimeExtensionPort } from "./types.js";

export const EXTENSION_CONTEXT_PROVIDER_MAX_CHARS = 4_000;
export const EXTENSION_CONTEXT_TOTAL_MAX_CHARS = 12_000;
const TRUNCATION_MARKER = "\n[truncated]";

/** Calls every provider once, in load order, and returns the combined, capped text. */
export async function collectExtensionContext(
  port: RuntimeExtensionPort | undefined,
  input: { cwd: string; workspaceRoot: string; sessionId: string },
): Promise<string | undefined> {
  const providers = port?.contextProviders() ?? [];
  if (providers.length === 0) return undefined;
  const results = await Promise.all(providers.map((provider) => provider.invoke(input)));
  const blocks: string[] = [];
  let total = 0;
  providers.forEach((provider, index) => {
    const text = cap(sanitize(results[index] ?? ""), EXTENSION_CONTEXT_PROVIDER_MAX_CHARS);
    if (!text) return;
    const block = `## ${provider.extensionId} (${provider.name})\n${text}`;
    if (total + block.length > EXTENSION_CONTEXT_TOTAL_MAX_CHARS) {
      const room = EXTENSION_CONTEXT_TOTAL_MAX_CHARS - total;
      if (room > 200) blocks.push(cap(block, room));
      total = EXTENSION_CONTEXT_TOTAL_MAX_CHARS;
      return;
    }
    blocks.push(block);
    total += block.length;
  });
  return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}

export function buildExtensionContextSection(text: string | undefined): ContextSection | null {
  const body = text?.trim();
  if (!body) return null;
  const content = `# Extension context\n${body}`;
  return {
    name: "Extension Context",
    source: "extension_context",
    injectionTarget: "meta_user",
    cacheHint: "dynamic",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}

function sanitize(text: string): string {
  if (typeof text !== "string") return "";
  let result = "";
  for (const char of text.replace(/\r\n?/gu, "\n")) {
    const code = char.charCodeAt(0);
    if (char === "\n" || char === "\t" || (code >= 0x20 && code !== 0x7f)) result += char;
  }
  return result.trim();
}

function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - TRUNCATION_MARKER.length).trimEnd()}${TRUNCATION_MARKER}`;
}
