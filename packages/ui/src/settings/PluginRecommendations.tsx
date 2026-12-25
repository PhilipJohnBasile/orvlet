import { useId, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { OrvletAvailablePluginSummary, OrvletPluginMarketplaceSummary } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { PLUGIN_TASK_BRIEF_LIMIT, recommendPlugins } from "./pluginRecommendationRanking.js";

export interface PluginRecommendationsProps {
  ready: boolean;
  marketplaces: readonly OrvletPluginMarketplaceSummary[];
  availablePlugins: readonly OrvletAvailablePluginSummary[];
  installedPluginIds: readonly string[];
  onReview: (pluginId: string) => void;
}

export function PluginRecommendations({
  ready,
  marketplaces,
  availablePlugins,
  installedPluginIds,
  onReview,
}: PluginRecommendationsProps) {
  const [taskBrief, setTaskBrief] = useState("");
  const id = useId();
  const { recommendations, truncated } = useMemo(
    () =>
      ready
        ? recommendPlugins({ taskBrief, marketplaces, availablePlugins, installedPluginIds })
        : { recommendations: [], truncated: false },
    [ready, taskBrief, marketplaces, availablePlugins, installedPluginIds],
  );
  return (
    <section
      aria-labelledby={`${id}-title`}
      data-testid="plugin-recommendations"
    >
      <details className="group pb-1">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-ui-base font-medium text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight
            className="size-3.5 shrink-0 text-foreground-subtle transition-transform duration-150 group-open:rotate-90"
            aria-hidden="true"
          />
          <span id={`${id}-title`} className="text-ui-base font-medium text-foreground">
            Match plugins to a task
          </span>
          <span className="ml-1 text-ui-sm font-normal text-foreground-subtle">
            Local metadata search
          </span>
        </summary>
        <div className="mt-3 space-y-3 pl-5">
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Matches plugins in your added sources by local metadata. A match is not an endorsement.
          </p>
          {ready ? (
            <>
              <label htmlFor={`${id}-brief`} className="block text-ui-sm font-medium text-foreground">
                Task brief
              </label>
              <Textarea
                id={`${id}-brief`}
                data-testid="plugin-recommendation-brief"
                value={taskBrief}
                maxLength={PLUGIN_TASK_BRIEF_LIMIT}
                placeholder="For example: review spreadsheets and CSV reports"
                aria-describedby={`${id}-privacy`}
                onChange={(event) => setTaskBrief(event.target.value.slice(0, PLUGIN_TASK_BRIEF_LIMIT))}
              />
              <p id={`${id}-privacy`} className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
                Up to 2,000 characters. This brief stays in this view; it is not saved or sent to a model or
                source. Review may fetch plugin details from your chosen source.
              </p>
            </>
          ) : null}
          <div aria-live="polite" className="space-y-3">
            {!ready ? (
              <p className="text-ui-sm text-foreground-subtle">
                Recommendations become available once your source inventory finishes loading.
              </p>
            ) : null}
            {ready && !taskBrief.trim() ? (
              <p className="text-ui-sm text-foreground-subtle">
                Describe a task to see matches from your added sources.
              </p>
            ) : null}
        {ready && taskBrief.trim() && recommendations.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">
            No matching plugins in the available personal-source metadata. Add or explicitly refresh
            sources to change the inventory.
          </p>
        ) : null}
        {recommendations.map((plugin) => (
          <article
            key={plugin.id}
            className="space-y-2 rounded-xl border border-border p-3"
            data-testid="plugin-recommendation"
            data-plugin-id={plugin.id}
          >
            <h3 className="text-ui-base font-medium text-foreground">{plugin.name}</h3>
            <p className="break-words text-ui-sm text-foreground-subtle">{plugin.description}</p>
            <p className="text-ui-sm text-foreground">
              Metadata matches: {plugin.matchedTerms.join(", ")}
            </p>
            <p className="text-ui-xs text-foreground-subtle">
              Declared components:{" "}
              {plugin.componentTypes.length
                ? plugin.componentTypes.join(", ")
                : "Not declared in cached catalog; review details"}
            </p>
            <p className="break-words text-ui-xs text-foreground-subtle">
              Source: {plugin.sourceName} ({plugin.sourceId}) · {plugin.provenance}
            </p>
            <p className="break-words text-ui-xs text-foreground-subtle">
              {plugin.license ? `Declared license: ${plugin.license}` : "License not declared"}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="plugin-recommendation-review"
              onClick={() => onReview(plugin.id)}
            >
              Review plugin
            </Button>
          </article>
        ))}
        {truncated ? (
          <p className="text-ui-xs text-foreground-subtle">
            Only the first 2,000 cached entries from up to 256 sources were considered.
          </p>
        ) : null}
      </div>
        </div>
      </details>
    </section>
  );
}
