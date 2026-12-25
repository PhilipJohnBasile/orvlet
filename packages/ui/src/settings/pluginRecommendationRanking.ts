import {
  isPublicStoreMarketplaceId,
  type OrvletAvailablePluginSummary,
  type OrvletPluginMarketplaceSummary,
} from "@orvlet/shared";

export const PLUGIN_TASK_BRIEF_LIMIT = 2_000;
const CANDIDATE_LIMIT = 2_000;
const SOURCE_LIMIT = 256;
const METADATA_LIMIT = 8_192;
const RESULT_LIMIT = 6;
const COMPONENTS = new Set(["agent", "command", "skill", "hook", "mcp", "lsp", "function"]);
const STOP_WORDS = new Set(
  "a an and are as at be by can do for from have help how i in into is it me my need of on or our please plugin plugins project task that the their this to tool tools use using want we with you your".split(
    " ",
  ),
);

export interface PluginRecommendation {
  id: string;
  name: string;
  description: string;
  matchedTerms: string[];
  componentTypes: string[];
  sourceName: string;
  sourceId: string;
  provenance: string;
  license: string | null;
  score: number;
}

export function isPluginRecommendationInventoryCurrent(input: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  loadedWorkspacePath: string | null;
  loadedWorkspaceIdentity: string | null;
  configScope: string | null;
  marketplaceAvailabilityKnown: boolean;
  loading: boolean;
  operationId: string | null;
}): boolean {
  return Boolean(
    input.workspacePath &&
    input.workspacePath === input.loadedWorkspacePath &&
    (input.workspaceIdentity?.trim() || input.workspacePath) ===
      (input.loadedWorkspaceIdentity?.trim() || input.loadedWorkspacePath) &&
    input.configScope === "user" &&
    input.marketplaceAvailabilityKnown &&
    !input.loading &&
    !input.operationId,
  );
}

/** Source metadata is display data, never markup, instructions or evidence of trust. */
function plainText(value: string, limit: number): string {
  return value
    .slice(0, limit)
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function normalizeTerm(term: string): string {
  if (term.length > 5 && term.endsWith("ing")) return term.slice(0, -3);
  if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
  if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) return term.slice(0, -1);
  return term;
}

function terms(text: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const raw of text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}+#]{1,63}/gu) ?? []) {
    if (STOP_WORDS.has(raw)) continue;
    const term = normalizeTerm(raw);
    if (!result.has(term)) result.set(term, raw);
    if (result.size >= 64) break;
  }
  return result;
}

function sourceProvenance(source: OrvletPluginMarketplaceSummary["source"]): string {
  const kind = source.source;
  if (kind === "url" || kind === "git") {
    if (typeof source.url !== "string" || source.url.length > 2_048) return "Configured source";
    try {
      const url = new URL(source.url);
      if (!["http:", "https:", "ssh:", "git:"].includes(url.protocol)) return "Configured source";
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      return plainText(`${kind}: ${url.href}`, 256);
    } catch {
      return "Configured source";
    }
  }
  const field =
    kind === "github"
      ? "repo"
      : kind === "npm"
        ? "package"
        : kind === "file" || kind === "directory"
          ? "path"
          : null;
  return field && typeof source[field] === "string"
    ? plainText(`${kind}: ${source[field]}`, 256)
    : "Configured source";
}

export function recommendPlugins(input: {
  taskBrief: string;
  marketplaces: readonly OrvletPluginMarketplaceSummary[];
  availablePlugins: readonly OrvletAvailablePluginSummary[];
  installedPluginIds?: readonly string[];
}): { recommendations: PluginRecommendation[]; truncated: boolean } {
  const taskTerms = terms(input.taskBrief.slice(0, PLUGIN_TASK_BRIEF_LIMIT));
  const truncated =
    input.availablePlugins.length > CANDIDATE_LIMIT || input.marketplaces.length > SOURCE_LIMIT;
  if (taskTerms.size === 0) return { recommendations: [], truncated };
  const sources = new Map(
    input.marketplaces
      .slice(0, SOURCE_LIMIT)
      .filter(
        (source) =>
          !source.isOfficial && !isPublicStoreMarketplaceId(source.id) && !source.refreshFailure,
      )
      .map((source) => [source.id, source]),
  );
  const installed = new Set(input.installedPluginIds);
  const candidates = new Map<string, PluginRecommendation>();
  for (const plugin of input.availablePlugins.slice(0, CANDIDATE_LIMIT)) {
    const source = sources.get(plugin.marketplace);
    if (!source || plugin.installed || installed.has(plugin.id) || candidates.has(plugin.id))
      continue;
    const name = plainText(plugin.name, 256);
    const description = plainText(plugin.description ?? "", METADATA_LIMIT - 256);
    const nameTerms = terms(name);
    const descriptionTerms = terms(description);
    let score = 0;
    const matchedTerms: string[] = [];
    for (const [term, original] of taskTerms) {
      const weight = (nameTerms.has(term) ? 3 : 0) + (descriptionTerms.has(term) ? 1 : 0);
      if (weight) {
        score += weight;
        matchedTerms.push(original);
      }
    }
    if (!score) continue;
    candidates.set(plugin.id, {
      id: plugin.id,
      name,
      description: description.slice(0, 320),
      matchedTerms: matchedTerms.slice(0, 8),
      componentTypes: [
        ...new Set(
          (plugin.componentTypes ?? []).slice(0, 32).filter((kind) => COMPONENTS.has(kind)),
        ),
      ],
      sourceName: plainText(source.name, 128),
      sourceId: plainText(source.id, 128),
      provenance: sourceProvenance(source.source),
      license: plugin.license ? plainText(plugin.license, 512) || null : null,
      score,
    });
  }
  return {
    recommendations: [...candidates.values()]
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, RESULT_LIMIT),
    truncated,
  };
}
