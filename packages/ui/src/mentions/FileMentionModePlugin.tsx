// Per-mention file mode bar (specs/file-mention-modes.md, rows 2774 and 2781): under the composer text, one row
// per @file mention with Path only / Contents / Summary, the token cost of each choice, and a summary written by
// the selected local model. Costs come from the model's own tokenizer when the selected model is the Orvlet
// Engine's loaded model; otherwise they stay the labelled four-characters-per-token estimate.
import { useCallback, useEffect, useRef, useState } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $nodesOfType } from "lexical";
import {
  FILE_MENTION_CONTENTS_MAX_BYTES,
  FILE_MENTION_MODES,
  FILE_MENTION_MODE_LABELS,
  fileMentionCost,
  measuredFileMentionCost,
  normalizeFileMentionMode,
  type FileMentionCost,
  type FileMentionMode,
} from "@orvlet/shared/file-mention-mode";
import { fileMentionTokenText, FILE_MENTION_SUMMARY_MAX_PROMPT_CHARS } from "@orvlet/shared/file-mention-local";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { PromptMentionNode } from "@/mentions/nodes/PromptMentionNode.js";

interface FileMentionRow {
  key: string;
  name: string;
  label: string;
  relativePath: string;
  absolutePath: string | undefined;
  mode: FileMentionMode;
}

interface Summary {
  text: string;
  tokens: number;
  model: string;
}

export const TID_FILE_MENTION_BAR = "file-mention-mode-bar";

export function FileMentionModePlugin({ selectedModelId }: { selectedModelId?: string }) {
  const [editor] = useLexicalComposerContext();
  const { fileService, providerSettingsService } = useServices();
  const platform = useOptionalPlatform();
  const [rows, setRows] = useState<FileMentionRow[]>([]);
  const [sizes, setSizes] = useState<Record<string, number | undefined>>({});
  const [texts, setTexts] = useState<Record<string, string | undefined>>({});
  const [summaries, setSummaries] = useState<Record<string, Summary>>({});
  const [measured, setMeasured] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [localModel, setLocalModel] = useState<string | null>(null);
  const asked = useRef(new Set<string>());
  const summarizing = useRef(new Set<string>());

  useEffect(() => {
    const read = () => {
      const next = editor.getEditorState().read(() =>
        $nodesOfType(PromptMentionNode)
          .filter((node) => node.getMention().category === "files" && node.getMention().data?.kind !== "directory")
          .map((node): FileMentionRow => {
            const mention = node.getMention();
            return {
              key: node.getKey(),
              name: mention.label,
              label: mention.label,
              relativePath: mention.data?.relativePath ?? mention.value,
              absolutePath: mention.data?.path,
              mode: normalizeFileMentionMode(mention.data?.fileMode),
            };
          }),
      );
      setRows((previous) => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next));
    };
    read();
    return editor.registerUpdateListener(read);
  }, [editor]);

  // The tokenizer belongs to the model the composer sends to. Only the Orvlet Engine's loaded model has one
  // here, so the local path is used when the selected model is exactly that model; anything else stays an estimate.
  useEffect(() => {
    let active = true;
    if (!selectedModelId) {
      setLocalModel(null);
      return () => {
        active = false;
      };
    }
    providerSettingsService
      .getOrvletEngineState()
      .then((state) => {
        if (!active) return;
        const loaded = state?.status?.model?.id ?? null;
        setLocalModel(loaded && loaded === selectedModelId ? loaded : null);
      })
      .catch(() => active && setLocalModel(null));
    return () => {
      active = false;
    };
  }, [providerSettingsService, selectedModelId]);

  const local = localModel !== null && platform?.engineFileMention !== undefined;

  // The file text, read once per mention, for contents cost and for the summary's input.
  useEffect(() => {
    let active = true;
    for (const row of rows) {
      const path = row.absolutePath;
      if (!path || path in texts) continue;
      if (row.mode === "path" && !local) continue;
      void fileService
        .readTextFile({ path, offset: 0, length: FILE_MENTION_CONTENTS_MAX_BYTES })
        .then((slice) => active && setTexts((current) => ({ ...current, [path]: slice.isBinary ? undefined : slice.content })))
        .catch(() => active && setTexts((current) => ({ ...current, [path]: undefined })));
    }
    return () => {
      active = false;
    };
  }, [rows, texts, fileService, local]);

  // A size makes the contents estimate meaningful before the file has been read.
  useEffect(() => {
    let active = true;
    for (const row of rows) {
      const path = row.absolutePath;
      if (!path || path in sizes) continue;
      void fileService
        .stat({ path })
        .then((stat) => active && setSizes((current) => ({ ...current, [path]: stat.size })))
        .catch(() => active && setSizes((current) => ({ ...current, [path]: undefined })));
    }
    return () => {
      active = false;
    };
  }, [rows, sizes, fileService]);

  // Count each choice with the model's tokenizer, once per distinct text.
  useEffect(() => {
    if (!local || !localModel || !platform?.engineFileMention) return;
    let active = true;
    for (const row of rows) {
      const text = row.absolutePath ? texts[row.absolutePath] : undefined;
      for (const mode of FILE_MENTION_MODES) {
        const countText = fileMentionTokenText({
          mode,
          relativePath: row.relativePath,
          label: row.label,
          ...(text !== undefined ? { fileText: text } : {}),
          ...(summaries[row.key] ? { summary: summaries[row.key]!.text } : {}),
        });
        if (countText === undefined) continue;
        const requestKey = `${localModel}\n${countText}`;
        if (asked.current.has(requestKey)) continue;
        asked.current.add(requestKey);
        const pending = platform?.engineFileMention?.({ action: "tokenize", model: localModel, text: countText });
        if (!pending) continue;
        void pending
          .then((result) => {
            if (!active) return;
            if (result.ok && result.action === "tokenize") setMeasured((current) => ({ ...current, [requestKey]: result.tokens }));
            else asked.current.delete(requestKey);
          })
          .catch(() => active && asked.current.delete(requestKey));
      }
    }
    return () => {
      active = false;
    };
  }, [rows, texts, summaries, local, localModel, platform]);

  const summarize = useCallback(
    async (row: FileMentionRow) => {
      if (!local || !localModel || !platform?.engineFileMention) {
        setErrors((current) => ({ ...current, [row.key]: "No local model is selected: Summary needs one." }));
        editor.update(() => {
          const node = $nodesOfType(PromptMentionNode).find((candidate) => candidate.getKey() === row.key);
          node?.setFileMode("path");
        });
        return;
      }
      if (!row.absolutePath || summarizing.current.has(row.key)) return;
      const text = texts[row.absolutePath];
      if (text === undefined) {
        setErrors((current) => ({ ...current, [row.key]: "Not attached: the file text could not be read." }));
        return;
      }
      summarizing.current.add(row.key);
      setBusy((current) => ({ ...current, [row.key]: true }));
      setErrors((current) => ({ ...current, [row.key]: undefined }));
      try {
        const result = await platform!.engineFileMention!({
          action: "summarize",
          model: localModel,
          path: row.relativePath,
          text: text.slice(0, FILE_MENTION_SUMMARY_MAX_PROMPT_CHARS),
        });
        if (result.ok && result.action === "summarize") {
          setSummaries((current) => ({ ...current, [row.key]: { text: result.summary, tokens: result.tokens, model: result.model } }));
          editor.update(() => {
            const node = $nodesOfType(PromptMentionNode).find((candidate) => candidate.getKey() === row.key);
            node?.setSummaryText(result.summary);
          });
        } else {
          // Nothing usable was written: keep the mention on Path only so the message never claims a summary.
          setErrors((current) => ({ ...current, [row.key]: result.ok ? "The local model returned no summary." : result.message }));
          editor.update(() => {
            const node = $nodesOfType(PromptMentionNode).find((candidate) => candidate.getKey() === row.key);
            node?.setFileMode("path");
          });
        }
      } catch (error) {
        setErrors((current) => ({ ...current, [row.key]: error instanceof Error ? error.message : String(error) }));
      } finally {
        summarizing.current.delete(row.key);
        setBusy((current) => ({ ...current, [row.key]: false }));
      }
    },
    [editor, local, localModel, platform, texts],
  );

  const choose = useCallback(
    (row: FileMentionRow, mode: FileMentionMode) => {
      editor.update(() => {
        const node = $nodesOfType(PromptMentionNode).find((candidate) => candidate.getKey() === row.key);
        node?.setFileMode(mode);
      });
      if (mode === "summary" && !summaries[row.key]) void summarize(row);
      if (mode !== "summary") setErrors((current) => ({ ...current, [row.key]: undefined }));
    },
    [editor, summarize, summaries],
  );

  if (rows.length === 0) return null;
  return (
    <div data-testid={TID_FILE_MENTION_BAR} className="flex flex-col gap-1 px-2 py-1 text-ui-sm text-foreground-subtle">
      {rows.map((row) => {
        const text = row.absolutePath ? texts[row.absolutePath] : undefined;
        const summary = summaries[row.key];
        const costs = FILE_MENTION_MODES.map((mode): FileMentionCost => {
          const countText = fileMentionTokenText({
            mode,
            relativePath: row.relativePath,
            label: row.label,
            ...(text !== undefined ? { fileText: text } : {}),
            ...(summary ? { summary: summary.text } : {}),
          });
          const key = localModel && countText !== undefined ? `${localModel}\n${countText}` : undefined;
          const tokens = key ? measured[key] : undefined;
          if (tokens !== undefined) return measuredFileMentionCost(mode, tokens, mode === "contents" && (text?.length ?? 0) >= FILE_MENTION_CONTENTS_MAX_BYTES);
          return fileMentionCost({
            mode,
            relativePath: row.relativePath,
            sizeBytes: row.absolutePath ? sizes[row.absolutePath] : undefined,
          });
        });
        const active = costs.find((cost) => cost.mode === row.mode)!;
        return (
          <div key={row.key}>
            <div data-testid="file-mention-mode-row" data-mode={row.mode} className="flex items-center gap-2">
              <span className="min-w-0 truncate font-medium text-foreground">{row.name}</span>
              <span role="group" aria-label={`How ${row.name} is sent`} className="flex gap-1">
                {FILE_MENTION_MODES.map((mode) => (
                  <Button
                    key={mode}
                    type="button"
                    size="xs"
                    variant={row.mode === mode ? "secondary" : "ghost"}
                    className={row.mode === mode ? "font-semibold ring-1 ring-border" : undefined}
                    aria-pressed={row.mode === mode}
                    data-testid={`file-mention-mode-${mode}`}
                    disabled={busy[row.key] === true}
                    title={describeCost(costs.find((cost) => cost.mode === mode)!)}
                    onClick={() => choose(row, mode)}
                  >
                    {FILE_MENTION_MODE_LABELS[mode]}
                    {busy[row.key] && mode === "summary" ? "…" : ""}
                  </Button>
                ))}
              </span>
              <span data-testid="file-mention-cost" className="ml-auto whitespace-nowrap">
                {describeCost(active)}
              </span>
            </div>
            <div data-testid="file-mention-costs" data-basis={active.basis} className="pl-1">
              {costs.map((cost) => `${FILE_MENTION_MODE_LABELS[cost.mode]} ${describeCost(cost)}`).join(" · ")}
              {active.basis === "tokenizer" && summary ? ` · ${summary.model}` : ""}
            </div>
            {summary ? (
              <div data-testid="file-mention-summary" className="pl-1 text-foreground-subtle">
                {summary.text}
              </div>
            ) : null}
            {errors[row.key] ? (
              <div role="alert" data-testid="file-mention-error" className="pl-1 text-foreground-subtle">
                {errors[row.key]}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function describeCost(cost: FileMentionCost): string {
  if (!cost.available) return cost.mode === "summary" ? "not written yet" : "unavailable";
  return `${cost.tokens} tokens${cost.basis === "tokenizer" ? "" : " (estimate)"}${cost.note ? ` - ${cost.note}` : ""}`;
}
