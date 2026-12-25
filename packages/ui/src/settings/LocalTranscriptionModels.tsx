import { useEffect, useState } from "react";
import {
  admitsTranscriptionModel,
  browseTranscriptionModels,
  type TranscriptionFilter,
} from "@orvlet/shared/local-transcription";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useLocalTranscriptionSetup } from "@/hooks/useLocalTranscriptionSetup.js";

/** Discovery only projects the local catalog; setup never starts recording. */
export function LocalTranscriptionModels({ language }: { language: string }) {
  const { setup, state } = useLocalTranscriptionSetup();
  useEffect(() => {
    setup.cancel();
  }, [language, setup]);
  const [filter, setFilter] = useState<TranscriptionFilter>({
    search: "",
    languages: [],
    installedOnly: false,
    sort: "recommendation",
    accuracyLanguage: "",
  });
  const [languageText, setLanguageText] = useState("");
  const models = browseTranscriptionModels(state.models, filter);
  const busy = ["catalog", "download", "verification", "selection"].includes(state.phase);
  if (state.phase === "closed")
    return (
      <div className="px-4 py-3 text-ui-base">
        <Button variant="outline" onClick={() => void setup.open(language)}>
          Set up local transcription
        </Button>
      </div>
    );
  return (
    <section aria-label="Local transcription models" className="space-y-3 px-4 py-3 text-ui-base">
      <p>
        Browse verified metadata from your licensed local sources. Recording requires a separate
        Record action.
      </p>
      <Input
        aria-label="Search transcription models"
        placeholder="Search models"
        value={filter.search}
        onChange={(event) => setFilter({ ...filter, search: event.target.value })}
      />
      <Input
        aria-label="Required speech languages"
        placeholder="Required language tags, separated by commas"
        value={languageText}
        onChange={(event) => {
          setLanguageText(event.target.value);
          setFilter({
            ...filter,
            languages: event.target.value
              .split(",")
              .map((value) => value.trim())
              .filter(Boolean),
          });
        }}
      />
      <label className="flex items-center gap-2">
        <Checkbox
          aria-label="Installed models only"
          checked={filter.installedOnly}
          onCheckedChange={(checked) => setFilter({ ...filter, installedOnly: checked === true })}
        />
        Installed models only
      </label>
      <Input
        aria-label="Accuracy measurement language"
        placeholder="Accuracy language tag"
        value={filter.accuracyLanguage}
        onChange={(event) => setFilter({ ...filter, accuracyLanguage: event.target.value })}
      />
      <Select
        value={filter.sort}
        onValueChange={(sort) =>
          setFilter({ ...filter, sort: sort as TranscriptionFilter["sort"] })
        }
      >
        <SelectTrigger aria-label="Sort transcription models">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="recommendation">Recommendation</SelectItem>
          <SelectItem value="size">Download size</SelectItem>
          <SelectItem value="accuracy">Measured accuracy</SelectItem>
          <SelectItem value="speed">Measured speed</SelectItem>
        </SelectContent>
      </Select>
      <p>Selected model: {state.selectedModelId ?? "No model selected"}</p>
      {state.selectionUnavailable ? <p role="status">The saved speech selection is unavailable. Verified alternatives remain available below.</p> : null}
      {state.recordedTestTranscript !== undefined ? (
        <p aria-label="Recorded test transcript">{state.recordedTestTranscript}</p>
      ) : null}
      {models.length === 0 ? <p>No verified compatible models match these filters.</p> : null}
      {models.map((model) => (
        <div key={model.id} className="space-y-1">
          <p>
            {model.name} — {model.source} — {model.license} —{" "}
            {model.installed ? "Installed" : "Not installed"}
          </p>
          <p>
            {model.downloadBytes === undefined
              ? "Download size unavailable"
              : `${model.downloadBytes} bytes`}
          </p>
          <p>Recommendation rank: {model.recommendation ?? "unavailable"}</p>
          {model.accuracy.length ? (
            model.accuracy.map((entry, index) => (
              <p key={index}>
                Word error rate ({entry.language}): {entry.value}.{" "}
                {entry.provenance === "external" ? "External benchmark" : "Measured on this Mac"};{" "}
                {entry.source}; {entry.conditions}; {entry.measuredAt}
              </p>
            ))
          ) : (
            <p>Accuracy measurement unavailable</p>
          )}
          {model.speed ? (
            <p>
              Real-time factor: {model.speed.value}.{" "}
              {model.speed.provenance === "external"
                ? "External benchmark"
                : "Measured on this Mac"}
              ; {model.speed.source}; {model.speed.conditions}; {model.speed.measuredAt}
            </p>
          ) : (
            <p>Speed measurement unavailable</p>
          )}
          <Button
            variant="outline"
            disabled={busy || !state.language || !admitsTranscriptionModel(model, [state.language])}
            onClick={() => setup.propose(model.id)}
          >
            {state.modelId === model.id ? "Proposed model" : "Propose model"}
          </Button>
        </div>
      ))}
      {state.language ? <p>Spoken language: {state.language}</p> : null}
      {state.message ? <p role="alert">{state.message}</p> : null}
      {busy ? (
        <p role="status">
          {state.phase === "catalog" ? "Reading local catalog…" : `${state.phase}…`}
        </p>
      ) : null}
      {state.phase === "ready" ? (
        <p role="status">Local model selected. Use Record separately when ready.</p>
      ) : null}
      <div className="flex gap-2">
        {state.failure === "catalog" ? (
          <Button onClick={() => void setup.open(language)}>Retry local catalog</Button>
        ) : null}
        {state.modelId && !state.installed ? (
          <Button disabled={busy} onClick={() => void setup.download()}>
            Download approved model
          </Button>
        ) : null}
        {state.modelId && state.installed ? (
          <Button disabled={busy} onClick={() => void setup.select()}>
            {state.failure === "selection" ? "Retry selection" : "Verify and select"}
          </Button>
        ) : null}
        <Button variant="outline" onClick={setup.cancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}
