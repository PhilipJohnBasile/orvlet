/* eslint-disable max-lines -- Store detail page hero/sample prompts/component sections/info area/advanced sections organized for a consistent page, with screenshots matched 1:1. */
import { useState, type ReactNode } from "react";
import {
  Anchor,
  ArrowRight,
  Bot,
  ChevronRight,
  Code2,
  ExternalLink,
  Loader2,
  MessagesSquare,
  RefreshCw,
  Server,
  SquareFunction,
  Terminal,
  TriangleAlert,
  WandSparkles,
} from "lucide-react";
import type { OrvletPluginComponentKind, OrvletPluginsDescribeResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { PluginStoreAvatar } from "@/settings/PluginStoreAvatar.js";
import { PluginStarterPromptsSection } from "@/settings/PluginStarterPrompts.js";
import { ThemeHeroVisual } from "@/openWorkspacePageThemeHero.js";
import { bundledPluginGlyphUrl } from "@/lib/bundledPluginGlyphs.js";
import {
  PluginStoreInstallButton,
  PluginStoreItemMenu,
  type PluginStoreActions,
} from "@/settings/PluginStoreCard.js";
import {
  isTrustedImageUrl,
  KNOWN_CATEGORY_LABEL_IDS,
  resolveItemDescription,
  resolveStoreCategory,
  resolveItemDisplayName,
  resolveLocalizedList,
  type StorePluginItem,
} from "@/settings/pluginStoreListing.js";
import {
  buildInstalledPluginDisplayGroups,
  describeResultToDisplayGroups,
} from "@/settings/pluginManagedResourceGroups.js";
import type { PluginComponentDisplayGroup } from "@/settings/PluginComponentGroups.js";
import { PluginContextCostSummary } from "@/settings/PluginContextCostSummary.js";
import type { PluginDescribeEntry } from "@/store/pluginManagementStore.js";

// The component section order matches the screenshot: MCP servers -> Skills -> Commands -> Agents -> Hooks.
const SECTION_ORDER: OrvletPluginComponentKind[] = ["mcp", "lsp", "skill", "function", "command", "agent", "hook"];

const SECTION_TITLE_IDS: Record<OrvletPluginComponentKind, string> = {
  mcp: "settings.plugins.store.section.mcp",
  skill: "settings.plugins.store.section.skills",
  command: "settings.plugins.store.section.commands",
  agent: "settings.plugins.store.section.agents",
  hook: "settings.plugins.store.section.hooks",
  lsp: "settings.plugins.store.section.lsp",
  function: "settings.plugins.store.section.functions",
};

// Share the same icons and copy as the resource settings list, to avoid inconsistent icon identities in the detail page.
const SECTION_ICONS: Record<OrvletPluginComponentKind, typeof Server> = {
  mcp: Server,
  skill: WandSparkles,
  command: Terminal,
  agent: Bot,
  hook: Anchor,
  lsp: Code2,
  function: SquareFunction,
};

type ExamplePromptDocumentIcon = "documents" | "pdf" | "spreadsheets";

const EXAMPLE_PROMPT_DOCUMENT_ICON_URLS: Record<ExamplePromptDocumentIcon, string> = {
  documents: bundledPluginGlyphUrl("documents"),
  pdf: bundledPluginGlyphUrl("pdf"),
  spreadsheets: bundledPluginGlyphUrl("spreadsheets"),
};

function resolveExamplePromptDocumentIcon(prompt: string): ExamplePromptDocumentIcon {
  if (/\bpdf\b/iu.test(prompt)) {
    return "pdf";
  }
  if (/\b(?:csv|xlsx|excel)\b/iu.test(prompt)) {
    return "spreadsheets";
  }
  return "documents";
}

export function PluginStoreDetailView({
  item,
  actions,
  describeEntry,
  onRetryDescribe,
  onUsePrompt,
  onStartStarterPrompt,
  advanced,
}: {
  item: StorePluginItem;
  actions: PluginStoreActions;
  describeEntry?: PluginDescribeEntry;
  onRetryDescribe: () => void;
  /** A manifest starter prompt: a new task with exactly this text, unsent (specs/plugin-starter-prompts.md). */
  onStartStarterPrompt?: (prompt: string) => void;
  /** Sample: a standard new task pre-filled with a canonical Plugin mention + example prompt (not sent automatically); if not installed, prompt to install first. */
  onUsePrompt: (item: StorePluginItem, prompt: string) => void;
  /** Advanced area (rootPath/hook list/config items), injected by the parent only when the plugin is installed and running. */
  advanced?: ReactNode;
}) {
  const { intl, locale } = useOrvletIntl();
  const displayName = resolveItemDisplayName(item, locale);
  const description = resolveItemDescription(item, locale);
  const heroImage = item.listing?.heroImage;
  const examplePrompts =
    resolveLocalizedList(locale, item.listing?.examplePrompts, item.listing?.examplePromptsI18n) ??
    [];
  const describeMetadata =
    describeEntry?.status === "loaded" ? describeEntry.data?.metadata : undefined;

  const componentGroups: PluginComponentDisplayGroup[] = item.info
    ? buildInstalledPluginDisplayGroups(item.info)
    : describeEntry?.status === "loaded" && describeEntry.data
      ? describeResultToDisplayGroups(describeEntry.data)
      : [];
  const orderedGroups = SECTION_ORDER.map((kind) =>
    componentGroups.find((group) => group.kind === kind),
  ).filter((group): group is PluginComponentDisplayGroup => group !== undefined);
  const componentsLoading = !item.info && (describeEntry?.status ?? "loading") === "loading";
  const componentsFailed = !item.info && describeEntry?.status === "error";

  return (
    <div className="space-y-8" data-testid="plugin-store-detail" data-plugin-id={item.id}>
      {/* Header: after the large icon, the display name and menu/primary button are in one row; the description and source are on another line. */}
      <div className="space-y-3">
        <PluginStoreAvatar item={item} className="size-16 rounded-2xl" iconClassName="size-6" />
        <div
          className="flex min-w-0 items-center justify-between gap-3"
          data-testid="plugin-store-title-actions"
        >
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="min-w-0 truncate text-ui-xl font-semibold text-foreground">
              {displayName}
            </h1>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {item.installed ? (
              <>
                <PluginStoreItemMenu
                  item={item}
                  actions={actions}
                  triggerVariant="outline"
                  triggerSize="icon-lg"
                />
                {/* The top example and the example prompt share the same canonical structure; an empty prompt is pre-filled with only a Plugin mention. */}
                <Button
                  type="button"
                  variant="default"
                  size="lg"
                  data-testid="plugin-store-try-now"
                  data-plugin-id={item.id}
                  onClick={() => onUsePrompt(item, "")}
                >
                  <MessagesSquare className="size-3.5" aria-hidden="true" />
                  {intl.formatMessage({ id: "settings.plugins.store.tryNow" })}
                </Button>
              </>
            ) : (
              <>
                {actions.onResetConfig ? (
                  <PluginStoreItemMenu
                    item={item}
                    actions={actions}
                    triggerVariant="outline"
                    triggerSize="icon-lg"
                  />
                ) : null}
                <PluginStoreInstallButton item={item} actions={actions} size="lg" />
              </>
            )}
          </div>
        </div>
        {description ? (
          <p data-testid="plugin-store-description" className="text-ui-base text-foreground-subtle">
            {description}
          </p>
        ) : null}
        {item.orphaned ? (
          <p
            data-testid="plugin-store-source-degraded"
            data-plugin-id={item.id}
            className="flex items-center gap-1.5 text-ui-base text-warning"
          >
            <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
            {intl.formatMessage({ id: "settings.plugins.store.sourceMissing" })}
          </p>
        ) : null}
      </div>

      {/* Hero area: sample prompt capsules over a vertical cover; no images but with prompts -> capsule list only; neither -> not rendered. */}
      {isTrustedImageUrl(heroImage) || examplePrompts.length > 0 ? (
        <HeroSection
          item={item}
          displayName={displayName}
          examplePrompts={examplePrompts}
          heroImage={heroImage}
          onUsePrompt={onUsePrompt}
        />
      ) : null}

      <PluginStarterPromptsSection
        info={item.info}
        {...(onStartStarterPrompt ? { onStartPrompt: onStartStarterPrompt } : {})}
      />

      {/* The component sections: use the installed component list (OrvletPluginInfo.components); candidates are taken on demand from plugins/describe. */}
      {componentsLoading ? (
        <div
          className="flex items-center gap-2 py-2 text-ui-base text-foreground-subtle"
          data-testid="plugin-store-components-loading"
        >
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          <span>
            {intl.formatMessage({ id: "settings.plugins.marketplace.componentsLoading" })}
          </span>
        </div>
      ) : componentsFailed ? (
        <div
          className="flex items-center justify-between gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-ui-base text-foreground-subtle"
          data-testid="plugin-store-components-error"
        >
          <span>{intl.formatMessage({ id: "settings.plugins.marketplace.componentsError" })}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="plugin-store-components-retry"
            onClick={onRetryDescribe}
          >
            <RefreshCw className="size-3" aria-hidden="true" />
            {intl.formatMessage({ id: "settings.plugins.marketplace.componentsRetry" })}
          </Button>
        </div>
      ) : (
        <>
          {orderedGroups.length > 0 ? <PluginContextCostSummary groups={orderedGroups} /> : null}
          {orderedGroups.map((group) => <ComponentSection key={group.kind} group={group} />)}
        </>
      )}

      {/* Info area: listing takes priority, falling back to manifest (at runtime/describe); ignore when neither has a value. */}
      <InfoSection item={item} describeMetadata={describeMetadata} />

      {advanced}
    </div>
  );
}

function HeroSection({
  item,
  displayName,
  examplePrompts,
  heroImage,
  onUsePrompt,
}: {
  item: StorePluginItem;
  displayName: string;
  examplePrompts: string[];
  heroImage: string | undefined;
  onUsePrompt: (item: StorePluginItem, prompt: string) => void;
}) {
  const [heroFailed, setHeroFailed] = useState(false);
  const showHeroImage = isTrustedImageUrl(heroImage) && !heroFailed;
  const prompts = examplePrompts.map((prompt) => {
    const documentIcon = resolveExamplePromptDocumentIcon(prompt);
    return (
      <button
        key={prompt}
        type="button"
        data-testid="plugin-store-example-prompt"
        data-plugin-id={item.id}
        // The colored hero area consistently uses the dark, semi-transparent capsules from the reference design, rather than turning into plain cards as in the bottom chart.
        className="group/prompt flex w-fit max-w-2xl items-center gap-2.5 rounded-3xl bg-black/75 px-3.5 py-2.5 text-left text-ui-base text-white shadow-lg backdrop-blur-md transition-colors hover:bg-black/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => onUsePrompt(item, prompt)}
      >
        <img
          src={EXAMPLE_PROMPT_DOCUMENT_ICON_URLS[documentIcon]}
          alt=""
          aria-hidden="true"
          className="size-7 shrink-0 object-contain"
        />
        <span className="shrink-0 font-medium text-white/70">{displayName}</span>
        <span className="min-w-0 whitespace-normal">{prompt}</span>
        <span
          aria-hidden="true"
          className="flex size-9 shrink-0 items-center justify-center rounded-full bg-white/15 transition-colors group-hover/prompt:bg-white/25"
        >
          <ArrowRight className="size-4" />
        </span>
      </button>
    );
  });

  if (!showHeroImage && prompts.length === 0) return null;

  return (
    <div
      className="relative min-h-72 overflow-hidden rounded-3xl sm:aspect-[3/1] sm:min-h-0"
      data-testid="plugin-store-hero"
    >
      <ThemeHeroVisual className="pointer-events-none absolute inset-0" />
      {showHeroImage ? (
        <img
          src={heroImage}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="absolute inset-0 size-full select-none object-cover opacity-80"
          onError={() => setHeroFailed(true)}
        />
      ) : null}
      <div
        className="absolute inset-0 bg-black/15"
        data-testid="plugin-store-hero-overlay"
        aria-hidden="true"
      />
      {prompts.length > 0 ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 p-5 sm:p-8">
          {prompts}
        </div>
      ) : null}
    </div>
  );
}

function ComponentSection({ group }: { group: PluginComponentDisplayGroup }) {
  const { intl } = useOrvletIntl();
  const Icon = SECTION_ICONS[group.kind];
  return (
    <section data-testid="plugin-store-component-section" data-component-kind={group.kind}>
      <div className="flex items-baseline gap-2 border-b border-border pb-2">
        <h2 className="text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: SECTION_TITLE_IDS[group.kind] })}
        </h2>
        <span className="text-ui-base text-foreground-subtle">{group.count}</span>
      </div>
      <ul className="mt-1 divide-y divide-border/60">
        {group.items.map((componentItem) => (
          <li key={componentItem.name} className="flex min-w-0 items-center gap-3 py-2.5">
            <span
              aria-hidden="true"
              className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle"
            >
              <Icon className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-ui-base font-medium text-foreground">
                {componentItem.name}
              </div>
              {componentItem.description ? (
                <div className="mt-0.5 line-clamp-1 text-ui-base text-foreground-subtle">
                  {componentItem.description}
                </div>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function InfoSection({
  item,
  describeMetadata,
}: {
  item: StorePluginItem;
  describeMetadata: OrvletPluginsDescribeResult["metadata"];
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const listing = item.listing;
  const developer = listing?.author ?? item.info?.author ?? describeMetadata?.author;
  const category = resolveStoreCategory(listing?.category);
  const categoryLabelId = category ? KNOWN_CATEGORY_LABEL_IDS[category] : undefined;
  const categoryLabel = category
    ? categoryLabelId
      ? intl.formatMessage({ id: categoryLabelId })
      : category
    : undefined;
  const version =
    item.info?.version ??
    item.installedMeta?.version ??
    item.summary?.version ??
    describeMetadata?.version;
  const website = pickHttpsUrl(listing?.homepage, item.info?.homepage, describeMetadata?.homepage);
  const privacyPolicy = pickHttpsUrl(listing?.privacyPolicy);
  const termsOfService = pickHttpsUrl(listing?.termsOfService);

  const rows: Array<{ key: string; label: string; value: ReactNode }> = [];
  if (developer) {
    rows.push({
      key: "developer",
      label: intl.formatMessage({ id: "settings.plugins.store.info.developer" }),
      value: developer,
    });
  }
  if (categoryLabel) {
    rows.push({
      key: "category",
      label: intl.formatMessage({ id: "settings.plugins.store.info.category" }),
      value: categoryLabel,
    });
  }
  if (version) {
    rows.push({
      key: "version",
      label: intl.formatMessage({ id: "settings.plugins.store.info.version" }),
      value: version,
    });
  }
  const linkRows: Array<{ key: string; label: string; url: string }> = [];
  if (website) {
    linkRows.push({
      key: "website",
      label: intl.formatMessage({ id: "settings.plugins.store.info.website" }),
      url: website,
    });
  }
  if (privacyPolicy) {
    linkRows.push({
      key: "privacyPolicy",
      label: intl.formatMessage({ id: "settings.plugins.store.info.privacyPolicy" }),
      url: privacyPolicy,
    });
  }
  if (termsOfService) {
    linkRows.push({
      key: "termsOfService",
      label: intl.formatMessage({ id: "settings.plugins.store.info.termsOfService" }),
      url: termsOfService,
    });
  }
  if (rows.length === 0 && linkRows.length === 0) return null;

  return (
    <section>
      <div className="border-b border-border pb-2">
        <h2 className="text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.plugins.store.info.title" })}
        </h2>
      </div>
      <dl className="mt-3 space-y-2.5">
        {rows.map((row) => (
          <div key={row.key} className="grid grid-cols-[8rem_minmax(0,1fr)] items-baseline gap-3">
            <dt className="text-ui-base text-foreground-subtle">{row.label}</dt>
            <dd className="min-w-0 truncate text-ui-base text-foreground">{row.value}</dd>
          </div>
        ))}
        {linkRows.map((row) => (
          <div key={row.key} className="grid grid-cols-[8rem_minmax(0,1fr)] items-baseline gap-3">
            <dt className="text-ui-base text-foreground-subtle">{row.label}</dt>
            <dd className="min-w-0">
              <button
                type="button"
                title={row.url}
                aria-label={`${row.label}: ${row.url}`}
                className="inline-flex items-center gap-1 rounded-md text-ui-base text-foreground transition-colors hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                onClick={() => platform?.openExternal(row.url)}
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </button>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** The external chain is released https (Information area rendering layer unified receipt, schema Not to do the exam.) */
function pickHttpsUrl(...candidates: Array<string | undefined>): string | undefined {
  return candidates.find(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate.startsWith("https://"),
  );
}

/** Advanced coating area shell: detailed ”more details” on the bottom of the page, content is injected by the parent class ( rootPath/Hook clearly/to configure). */
export function PluginStoreAdvancedSection({ children }: { children: ReactNode }) {
  const { intl } = useOrvletIntl();
  return (
    <details
      className="group/advanced border-t border-border pt-4"
      data-testid="plugin-store-advanced"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 text-ui-base font-medium text-foreground-subtle transition-colors hover:text-foreground">
        <ChevronRight
          className="size-3.5 transition-transform group-open/advanced:rotate-90"
          aria-hidden="true"
        />
        {intl.formatMessage({ id: "settings.plugins.detail.moreDetails" })}
      </summary>
      <div className="mt-3 space-y-3">{children}</div>
    </details>
  );
}
