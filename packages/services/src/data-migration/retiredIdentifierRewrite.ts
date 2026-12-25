/**
 * Pure rewrite rules of the one-time data migration that replaces identifiers written under the product's
 * pre-rename (ZCode) spelling. The literals below are the frozen stored values the migration looks for; no
 * other code reads them. See specs/orvlet-identity.md, "One-time data migration".
 */

const LEGACY_EXTENSION_KEY = "zcode";
const CURRENT_EXTENSION_KEY = "orvlet";
const LEGACY_THEMES: Readonly<Record<string, string>> = {
  "zai-dark": "orvlet-dark",
  "zai-light": "orvlet-light",
};
const LEGACY_AGENT_PROVIDER = "glm";
const CURRENT_AGENT_PROVIDER = "orvlet";
const LEGACY_PLUGIN_MARKETPLACE = "zcode-plugins-official";
const CURRENT_PLUGIN_MARKETPLACE = "orvlet-plugins-official";
/** Parent keys whose `zcode` child held tool metadata or an error payload. */
const METADATA_PARENT_KEYS: ReadonlySet<string> = new Set(["_meta", "data"]);

/** Which stored file is being rewritten; each kind enables only the rules that apply to it. */
export type RetiredIdentifierFileKind =
  | "legacy-provider-config"
  | "app-settings"
  | "task-snapshot"
  | "cli-config"
  | "installed-plugins"
  | "known-marketplaces";

export interface RetiredIdentifierRewriteCounts {
  extensionKeys: number;
  metadataKeys: number;
  themes: number;
  agentProviders: number;
  pluginIds: number;
  marketplaceRecords: number;
}

export interface RetiredIdentifierRewriteResult {
  value: unknown;
  counts: RetiredIdentifierRewriteCounts;
}

interface RuleSet {
  extensionKeys: boolean;
  metadataKeys: boolean;
  themes: boolean;
  agentProviders: boolean;
  pluginIds: boolean;
  marketplaceRecords: boolean;
}

const RULES: Readonly<Record<RetiredIdentifierFileKind, RuleSet>> = {
  "legacy-provider-config": rules({ extensionKeys: true }),
  "app-settings": rules({ themes: true, pluginIds: true }),
  "task-snapshot": rules({ metadataKeys: true, agentProviders: true }),
  "cli-config": rules({ pluginIds: true }),
  "installed-plugins": rules({ pluginIds: true }),
  "known-marketplaces": rules({ marketplaceRecords: true }),
};

function rules(enabled: Partial<RuleSet>): RuleSet {
  return {
    extensionKeys: false,
    metadataKeys: false,
    themes: false,
    agentProviders: false,
    pluginIds: false,
    marketplaceRecords: false,
    ...enabled,
  };
}

export function emptyRetiredIdentifierCounts(): RetiredIdentifierRewriteCounts {
  return {
    extensionKeys: 0,
    metadataKeys: 0,
    themes: 0,
    agentProviders: 0,
    pluginIds: 0,
    marketplaceRecords: 0,
  };
}

export function countRetiredIdentifierRewrites(counts: RetiredIdentifierRewriteCounts): number {
  return Object.values(counts).reduce((total, count) => total + count, 0);
}

/**
 * Return a copy of a parsed JSON document with every retired identifier the file kind can hold replaced by
 * its current value, and how many of each were replaced. The input is never mutated, key order is kept, and
 * a document without retired identifiers comes back with all counts at zero.
 */
export function rewriteRetiredIdentifiers(
  document: unknown,
  kind: RetiredIdentifierFileKind,
): RetiredIdentifierRewriteResult {
  const counts = emptyRetiredIdentifierCounts();
  const ruleSet = RULES[kind];
  let value = document;
  if (ruleSet.marketplaceRecords) value = removeLegacyMarketplaceRecords(value, counts);
  value = rewriteNode(value, { ruleSet, counts, parentKey: undefined, path: [] });
  return { value, counts };
}

interface WalkContext {
  ruleSet: RuleSet;
  counts: RetiredIdentifierRewriteCounts;
  parentKey: string | undefined;
  path: readonly string[];
}

function rewriteNode(node: unknown, context: WalkContext): unknown {
  if (Array.isArray(node)) {
    return node.map((item, index) =>
      typeof item === "string"
        ? rewriteString(context.parentKey ?? "", item, context)
        : rewriteNode(item, { ...context, parentKey: undefined, path: [...context.path, String(index)] }),
    );
  }
  if (!isRecord(node)) return node;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(node)) {
    const nextKey = rewriteKey(node, key, context);
    const childContext = { ...context, parentKey: key, path: [...context.path, key] };
    // defineProperty keeps a stored "__proto__" key as data instead of changing the prototype.
    Object.defineProperty(result, nextKey, {
      value:
        typeof child === "string"
          ? rewriteString(key, child, context)
          : rewriteNode(child, childContext),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function rewriteKey(owner: Record<string, unknown>, key: string, context: WalkContext): string {
  const { ruleSet, counts } = context;
  if (key === LEGACY_EXTENSION_KEY && !Object.hasOwn(owner, CURRENT_EXTENSION_KEY)) {
    if (ruleSet.extensionKeys && isStoredProviderOrModelEntry(context.path)) {
      counts.extensionKeys++;
      return CURRENT_EXTENSION_KEY;
    }
    if (
      ruleSet.metadataKeys &&
      context.parentKey !== undefined &&
      METADATA_PARENT_KEYS.has(context.parentKey)
    ) {
      counts.metadataKeys++;
      return CURRENT_EXTENSION_KEY;
    }
  }
  if (ruleSet.pluginIds) {
    const current = rewritePluginId(key);
    if (current !== key && !Object.hasOwn(owner, current)) {
      counts.pluginIds++;
      return current;
    }
  }
  return key;
}

function rewriteString(key: string, value: string, context: WalkContext): string {
  const { ruleSet, counts } = context;
  if (ruleSet.themes && key === "theme" && Object.hasOwn(LEGACY_THEMES, value)) {
    counts.themes++;
    return LEGACY_THEMES[value]!;
  }
  if (ruleSet.agentProviders && key === "provider" && value === LEGACY_AGENT_PROVIDER) {
    counts.agentProviders++;
    return CURRENT_AGENT_PROVIDER;
  }
  if (ruleSet.pluginIds) {
    const current = rewritePluginId(value);
    if (current !== value) {
      counts.pluginIds++;
      return current;
    }
  }
  return value;
}

/** `zcode-plugins-official` alone or as the `@marketplace` suffix of a plugin id. */
function rewritePluginId(value: string): string {
  if (value === LEGACY_PLUGIN_MARKETPLACE) return CURRENT_PLUGIN_MARKETPLACE;
  const suffix = `@${LEGACY_PLUGIN_MARKETPLACE}`;
  if (value.length > suffix.length && value.endsWith(suffix)) {
    return `${value.slice(0, -suffix.length)}@${CURRENT_PLUGIN_MARKETPLACE}`;
  }
  return value;
}

/** Provider entries live at `provider.<id>` and model entries at `provider.<id>.models.<id>`. */
function isStoredProviderOrModelEntry(path: readonly string[]): boolean {
  if (path[0] !== "provider") return false;
  return path.length === 2 || (path.length === 4 && path[2] === "models");
}

/**
 * The retired vendor catalogue was registered under the legacy official id. It is dropped instead of renamed:
 * the official marketplace is bundled under its current id, and a renamed record would point the official id
 * at the retired vendor source.
 */
function removeLegacyMarketplaceRecords(
  document: unknown,
  counts: RetiredIdentifierRewriteCounts,
): unknown {
  if (!isRecord(document)) return document;
  const marketplaces = document.marketplaces;
  if (Array.isArray(marketplaces)) {
    const kept = marketplaces.filter((record) => !isLegacyMarketplaceRecord(record));
    counts.marketplaceRecords += marketplaces.length - kept.length;
    return kept.length === marketplaces.length ? document : { ...document, marketplaces: kept };
  }
  // The reader also accepts records keyed by id; drop the legacy one by key or by its own id.
  if (!isRecord(marketplaces)) return document;
  const keptEntries = Object.entries(marketplaces).filter(
    ([key, record]) => key !== LEGACY_PLUGIN_MARKETPLACE && !isLegacyMarketplaceRecord(record),
  );
  const removed = Object.keys(marketplaces).length - keptEntries.length;
  if (removed === 0) return document;
  counts.marketplaceRecords += removed;
  const kept: Record<string, unknown> = {};
  for (const [key, record] of keptEntries) {
    Object.defineProperty(kept, key, { value: record, enumerable: true, writable: true, configurable: true });
  }
  return { ...document, marketplaces: kept };
}

function isLegacyMarketplaceRecord(record: unknown): boolean {
  return isRecord(record) && record.id === LEGACY_PLUGIN_MARKETPLACE;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
