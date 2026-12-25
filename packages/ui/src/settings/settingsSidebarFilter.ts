import type { SettingsSectionId } from "@/lib/settingsNavigation.js";

/**
 * Extra search terms per section so the sidebar quick-filter finds inner sub-tabs and workflows
 * (e.g. searching "lora", "3d", "claude", "codex", "papers", or "downloads" highlights the owning parent).
 * The Cmd+K palette uses the same terms for its settings pages (specs/settings-structure.md, "Search terms").
 */
export const SECTION_KEYWORDS: Partial<Record<SettingsSectionId, string>> = {
  localModels: "on this mac runtime ollama mlx lm studio loaded ram hardware fit",
  modelLibrary: "get models browse catalog hugging face hf download gguf installed",
  modelProvider: "providers connections api keys openai anthropic google openrouter",
  modelEngine: "engine server monitor cache kv telemetry throughput backends mlx-lm vllm omlx",
  autoTune: "auto-tune autotune tune optimize kv cache prefill mtp speculative task presets sampling pareto waterfall",
  engineApi: "local api server openai anthropic ollama curl claude code codex opencode goose hermes integrations",
  modelMedia: "images audio speech voice tts stt whisper kokoro flux diffusion 3d mesh vision",
  modelLab: "training fine-tune lora qlora distill benchmark papers research recipes",
  weightSpace: "weights probe steer repair inspect safetensors layers quantize kld mixed-precision",
  modelComparisons: "compare arena side by side blind vote ab test",
  evaluations: "evals benchmark test cases rubric grading",
  plugin: "plugins marketplace browse install bundles",
  skill: "skills workflows prompts",
  commands: "slash commands custom actions",
  extensions: "extensions packages plugins",
  mcp: "mcp model context protocol servers tools",
  mcpApps: "apps interactive views ui",
  connectors: "apple connectors calendar mail notes reminders",
  subagents: "agents subagents coding agents acp dot bot profiles",
  computerUse: "computer use accessibility screen recording control apps click type screenshots allowed apps",
  browser: "browser use chrome web pages automation profile sign-in certificates",
  voice: "voice dictation dictate speech microphone transcription read aloud speak",
  knowledge: "knowledge collections documents embeddings index search files rag",
  remoteControl: "remote control pair phone device tailscale access from another device",
  privacy: "privacy network proxy socks pac certificate touch id approvals prompt injection telemetry",
  webSearch: "web search internet searxng brave tavily exa kagi duckduckgo",
};

/** The extra search terms of one section; every page of the Models group also matches "models". */
export function settingsSectionKeywords(id: SettingsSectionId, groupId?: string): string {
  return [groupId === "models" ? "models" : "", SECTION_KEYWORDS[id] ?? ""].filter(Boolean).join(" ");
}

/** Settings pages as palette search sections, each with its title and its search terms. */
export function settingsSearchSections(
  sections: ReadonlyArray<{ id: SettingsSectionId; titleId: string; groupId?: string }>,
  resolveLabel: (titleId: string) => string,
): Array<{ id: SettingsSectionId; title: string; keywords?: string }> {
  return sections.map((section) => {
    const keywords = settingsSectionKeywords(section.id, section.groupId);
    return { id: section.id, title: resolveLabel(section.titleId), ...(keywords ? { keywords } : {}) };
  });
}

export interface FilterableSection {
  id: SettingsSectionId;
  titleId: string;
}

export interface FilterableGroup<S extends FilterableSection> {
  id: string;
  titleId: string;
  sections: S[];
}

export function filterSettingsNavGroups<S extends FilterableSection>(
  groups: ReadonlyArray<FilterableGroup<S>>,
  query: string,
  resolveLabel: (titleId: string) => string,
): Array<FilterableGroup<S>> {
  const tokens = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) return [...groups];
  const filtered: Array<FilterableGroup<S>> = [];
  for (const group of groups) {
    const groupTitle = resolveLabel(group.titleId).toLowerCase();
    const matchingSections = group.sections.filter((section) => {
      const haystack = `${groupTitle} ${resolveLabel(section.titleId).toLowerCase()} ${section.id.toLowerCase()} ${SECTION_KEYWORDS[section.id] ?? ""}`;
      return tokens.every((token) => haystack.includes(token));
    });
    if (matchingSections.length > 0) {
      filtered.push({ ...group, sections: matchingSections });
    }
  }
  return filtered;
}

export function isEditableKeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * Resolves Cmd+1..9 (macOS) / Ctrl+1..9 (non-Mac) to a 0-based section index, or null if not a match.
 */
export function resolveSidebarShortcutIndex(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, isMac: boolean): number | null {
  if (event.altKey || event.shiftKey) return null;
  const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primary) return null;
  if (event.key < "1" || event.key > "9") return null;
  return Number(event.key) - 1;
}
