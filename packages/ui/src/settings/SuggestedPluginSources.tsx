import { Check, ExternalLink, Loader2, Plus } from "lucide-react";
import {
  isSuggestedSourceRegistered,
  listSuggestedPluginMarketplaces,
  type OrvletPluginMarketplaceSummary,
  type SuggestedPluginSource,
  type SuggestedSourceContent,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

const CONTENT_MESSAGE_IDS: Record<SuggestedSourceContent, string> = {
  plugins: "settings.plugins.suggestedSources.contents.plugins",
  skills: "settings.plugins.suggestedSources.contents.skills",
  mcp: "settings.plugins.suggestedSources.contents.mcp",
};

/**
 * Static suggested marketplaces (specs/plugin-sources.md). Rendering performs no network request;
 * a source is added only when the user presses Add, through the ordinary add-source operation.
 */
export function SuggestedPluginSources({
  marketplaces,
  operationId,
  onAdd,
  error,
}: {
  marketplaces: OrvletPluginMarketplaceSummary[];
  operationId: string | null;
  onAdd: (source: string) => void;
  error?: string | null;
}) {
  const { intl } = useOrvletIntl();
  const suggestions = listSuggestedPluginMarketplaces();
  return (
    <section className="space-y-2" data-testid="plugin-suggested-sources">
      <div className="space-y-1 px-1">
        <h3 className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "settings.plugins.suggestedSources.title" })}
        </h3>
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.plugins.suggestedSources.trustNote" })}
        </p>
      </div>
      {error ? (
        <div
          className="min-w-0 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm whitespace-pre-wrap break-words text-destructive"
          data-testid="plugin-suggested-source-error"
          role="alert"
        >
          {error}
        </div>
      ) : null}
      <div className="space-y-1">
        {suggestions.map((suggestion) => (
          <SuggestedPluginSourceRow
            key={suggestion.id}
            suggestion={suggestion}
            added={isSuggestedSourceRegistered(suggestion, marketplaces)}
            adding={operationId === `marketplace:add:${suggestion.source}`}
            busy={operationId !== null && operationId.startsWith("marketplace:add:")}
            onAdd={onAdd}
          />
        ))}
      </div>
    </section>
  );
}

function SuggestedPluginSourceRow({
  suggestion,
  added,
  adding,
  busy,
  onAdd,
}: {
  suggestion: SuggestedPluginSource;
  added: boolean;
  adding: boolean;
  busy: boolean;
  onAdd: (source: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const contents = suggestion.contents
    .map((content) => intl.formatMessage({ id: CONTENT_MESSAGE_IDS[content] }))
    .join(", ");
  return (
    <div
      data-testid="plugin-suggested-source-row"
      data-suggested-source-id={suggestion.id}
      className="flex items-start gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-hover"
    >
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-ui-base font-medium text-foreground">
            {suggestion.name}
          </span>
          {platform ? (
            <button
              type="button"
              className="shrink-0 text-foreground-subtle hover:text-foreground"
              aria-label={intl.formatMessage(
                { id: "settings.plugins.suggestedSources.openRepository" },
                { name: suggestion.name },
              )}
              title={suggestion.url}
              onClick={() => platform.openExternal(suggestion.url)}
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className="mt-0.5 text-ui-sm text-foreground-subtle">{suggestion.description}</div>
        <div className="mt-0.5 text-ui-sm text-foreground-subtle">
          {intl.formatMessage(
            { id: "settings.plugins.suggestedSources.meta" },
            { publisher: suggestion.publisher, contents, license: suggestion.license },
          )}
        </div>
      </div>
      {added ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled
          data-testid="plugin-suggested-source-added"
          data-suggested-source-id={suggestion.id}
        >
          <Check data-icon="inline-start" aria-hidden="true" />
          {intl.formatMessage({ id: "settings.plugins.suggestedSources.added" })}
        </Button>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          data-testid="plugin-suggested-source-add"
          data-suggested-source-id={suggestion.id}
          onClick={() => onAdd(suggestion.source)}
        >
          {adding ? (
            <Loader2 data-icon="inline-start" className="animate-spin" aria-hidden="true" />
          ) : (
            <Plus data-icon="inline-start" aria-hidden="true" />
          )}
          {intl.formatMessage({ id: "settings.plugins.suggestedSources.add" })}
        </Button>
      )}
    </div>
  );
}
