// ============================================================
// Memory Section Builder
// ============================================================

import type { ContextSection } from "../types.js";
import { estimateTokens } from "../utils.js";

export function buildMemorySection(memoryRoot: string | undefined): ContextSection | null {
  if (!memoryRoot) return null;

  const content = buildMemoryContent(memoryRoot);

  return {
    name: "Memory",
    source: "memory",
    injectionTarget: "system",
    cacheHint: "dynamic",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}

function buildMemoryContent(memoryRoot: string): string {
  return [
    "# Memory",
    "",
    `Durable Markdown notes live under \`${memoryRoot}/\`, which already exists (write directly via Write without running \`mkdir\`). Store one topic per file with YAML frontmatter:`,
    "",
    "```markdown",
    "---",
    "name: <kebab-case-slug>",
    "description: <short summary used for recall matching>",
    "metadata:",
    "  type: user | feedback | project | reference | decision",
    "---",
    "",
    "<concise fact; for feedback, project, or decision notes add **Why:** and **How to apply:** lines, and link related slugs as [[other-slug]].>",
    "```",
    "",
    "Link related notes with `[[slug]]` pointing to another file's `name:` field (forward links to topics not written yet are allowed).",
    "",
    "Categories: `user` (role, background, collaboration preferences); `feedback` (user corrections and confirmed working rules, plus rationale); `project` (active goals, deadlines, or external constraints not visible in git, using absolute calendar dates); `reference` (external links, dashboards, or issue trackers); `decision` (architectural choices, non-obvious root causes, or project conventions not obvious from code, with **Why:** and **How to apply:**).",
    "",
    "Keep `MEMORY.md` as a flat one-line-per-note index (`- [Title](file.md) — hook`) with no frontmatter and no inline note bodies; it is loaded into each session.",
    "",
    "Optional `metadata.layer`: `pinned` (always loaded once approved via MemoryEdit pin), `episodic` (session-specific note that decays unless recalled), `semantic` (default), or `identity` (default for `user`); optional `metadata.salience` in `[0, 1]` (default 0.5). When Memory tools are enabled, use MemoryRecall to search notes and MemoryRetain / MemoryEdit to save, pin, archive, or merge them while keeping `MEMORY.md` synchronized.",
    "",
    "For dated milestones or events, set `metadata.eventStart` (and optional `eventEnd`) as `YYYY-MM-DD` so recall labels them upcoming, active, or past. When the user corrects a stored preference or fact, update the existing file or pass `supersedes` to MemoryRetain so notes never contradict each other.",
    "",
    "Check existing topic files before adding a new one, and delete entries that become wrong. Do not store facts already recorded in the repository (code layout, commit history, `AGENTS.md`) or single-turn scratch notes; if asked to remember something like that, ask what non-obvious takeaway should persist.",
  ].join("\n");
}
