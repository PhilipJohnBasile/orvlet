// Remix a design system through a scoped chat message (specs/design-mode.md, "Design systems (row 2893)").
// Pure: builds the request and parses the agent's fenced JSON into token changes.
import { isSafeTokenValue } from "@orvlet/shared/design-systems";

export interface DesignRemixResult {
  changes: Record<string, string>;
  summary: string;
}

const TOKEN_NAME = /^[a-z0-9][a-z0-9.-]*$/u;

export function buildDesignRemixRequest(input: {
  systemName: string;
  systemId: string;
  version: string;
  tokens: Record<string, string>;
  request: string;
}): string {
  const tokens = Object.entries(input.tokens)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => `  "${name}": ${JSON.stringify(value)}`)
    .join(",\n");
  return [
    `Remix the design system "${input.systemName}" (${input.systemId}@${input.version}) for this project.`,
    "",
    "The user's request:",
    input.request.trim().slice(0, 1_000) || "Make it feel more considered.",
    "",
    "Current tokens:",
    `{\n${tokens}\n}`,
    "",
    "Reply with exactly one fenced ```json block and nothing else, in this shape:",
    '{"changes":{"token-name":"new value"},"summary":"one line about what changed"}',
    "",
    "Rules: change only token names that already exist in the list above; keep their kind (a colour stays a colour, a size stays a size); use hex, rgb(), hsl(), px or rem values with no url(), no @ and no semicolons; keep text on background at WCAG AA contrast in both light and dark; change at least one token and at most twelve.",
  ].join("\n");
}

/** The last fenced JSON object in the agent's answer, or the last bare object when no fence is present. */
export function parseDesignRemix(text: string | null | undefined): DesignRemixResult | null {
  if (!text) return null;
  const fences = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)].map((match) => match[1]!.trim());
  const candidates = [...fences.reverse(), text.trim()];
  for (const candidate of candidates) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    try {
      const value: unknown = JSON.parse(candidate.slice(start, end + 1));
      if (!value || typeof value !== "object") continue;
      const record = value as { changes?: unknown; summary?: unknown };
      if (!record.changes || typeof record.changes !== "object" || Array.isArray(record.changes)) continue;
      const changes: Record<string, string> = {};
      for (const [name, raw] of Object.entries(record.changes as Record<string, unknown>)) {
        if (!TOKEN_NAME.test(name) || typeof raw !== "string") continue;
        const value = raw.trim();
        if (!isSafeTokenValue(value)) continue;
        changes[name] = value;
        if (Object.keys(changes).length >= 12) break;
      }
      if (Object.keys(changes).length === 0) continue;
      return { changes, summary: typeof record.summary === "string" ? record.summary.trim().slice(0, 200) : "" };
    } catch {
      // Not JSON; try the next candidate.
    }
  }
  return null;
}
