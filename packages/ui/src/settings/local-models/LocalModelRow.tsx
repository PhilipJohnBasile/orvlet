/**
 * One model of a runtime on Settings > Local models: its facts, its fit on this Mac and the
 * management actions the runtime's driver supports (specs/provider-neutral-models.md).
 */
import { useState } from "react";
import { ChevronDownIcon, Loader2Icon, Trash2Icon } from "lucide-react";
import type { LocalRuntimeManagement, LocalRuntimeModel, LocalRuntimeStatus } from "@orvlet/services";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { ModelMark } from "@/components/ui/ModelMark.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalOrvletIntl } from "@/i18n/IntlProvider.js";
import { activateLocalRuntimeModelForChat } from "@/lib/localModelHandoff.js";
import { logger } from "@/logger.js";
import { formatContextWindowTokens } from "@/lib/tokenNumberFormat.js";
import { ModelFitBadge, modelFitInput } from "./ModelFitBadge.js";
import { OllamaModelfileEditorV153Row1100 } from "./OllamaModelfileEditorV153Row1100.js";
import { LmStudioLoadOptionsDialog } from "./LmStudioLoadOptionsDialog-v153-row-659.js";
import {
  describe,
  describeExpiry,
  formatBytes,
  runtimeManagement,
  shortModelName,
  supportsLmStudioCliLoadOptions,
} from "./localModelsShared.js";

const KEEP_ALIVE_OPTIONS = [
  { value: "5m", label: "Keep for 5 minutes" },
  { value: "30m", label: "Keep for 30 minutes" },
  { value: "2h", label: "Keep for 2 hours" },
  { value: "-1", label: "Keep until unloaded" },
] as const;

/** Context sizes offered for an Ollama copy; only those above the serving window and within the maximum. */
const CONTEXT_COPY_SIZES = [32_768, 65_536, 131_072] as const;

type Busy = "useInChat" | "load" | "unload" | "delete" | "copy" | "create" | null;

export function LocalModelRow({
  runtime,
  model,
  memoryTotalBytes,
  onUseInChat,
  onChanged,
}: {
  runtime: LocalRuntimeStatus;
  model: LocalRuntimeModel;
  /** This Mac's memory when the runtime runs on this Mac; the row then shows its fit. */
  memoryTotalBytes?: number;
  onUseInChat?: (providerId: string, modelId: string, label: string) => void;
  onChanged: () => void;
}) {
  const { providerSettingsService } = useServices();
  const locale = useOptionalOrvletIntl()?.locale ?? "en-US";
  const platform = useOptionalPlatform();
  const confirm = useConfirmDialog();
  const management = runtimeManagement(runtime);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loadOptionsOpen, setLoadOptionsOpen] = useState(false);
  const target = { baseUrl: runtime.baseUrl, model: model.modelId, runtime: runtime.runtime };

  const run = async (action: Exclude<Busy, null>, operation: () => Promise<unknown>): Promise<boolean> => {
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      await operation();
      onChanged();
      return true;
    } catch (actionError) {
      logger.warn(`[LocalModelsSection] ${action} failed`, actionError);
      setError(describe(actionError));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    const accepted = await confirm({
      title: `Delete ${model.modelId}?`,
      description: `This removes the model from ${runtime.name} on this Mac${
        model.sizeBytes ? ` and frees ${formatBytes(model.sizeBytes)}` : ""
      }. Downloading it again takes as long as the first time. Providers that list it keep their entry.`,
      confirmLabel: "Delete model",
      cancelLabel: "Cancel",
      confirmVariant: "destructive",
    });
    if (accepted) await run("delete", () => providerSettingsService.deleteLocalModel(target));
  };

  const copySizes = CONTEXT_COPY_SIZES.filter(
    (size) =>
      (model.contextWindow === undefined || size > model.contextWindow) &&
      (model.maxContextWindow === undefined ? true : size <= model.maxContextWindow),
  );
  const label = model.displayName ? shortModelName(model.displayName) : shortModelName(model.modelId);
  const metadataItems: Array<{ readonly key: string; readonly text: string; readonly title?: string }> = [];
  if (model.contextWindow !== undefined) {
    metadataItems.push({
      key: "context",
      text:
        model.maxContextWindow !== undefined
          ? `${formatContextWindowTokens(model.contextWindow)} of ${formatContextWindowTokens(model.maxContextWindow)} context`
          : `${formatContextWindowTokens(model.contextWindow)} context`,
      title: "Context window the server will use, of the model's maximum",
    });
  }
  if (model.supportsToolCall === true) metadataItems.push({ key: "tools", text: "Tools" });
  if (model.supportsImage === true) metadataItems.push({ key: "vision", text: "Vision" });
  if (model.supportsReasoning === true) metadataItems.push({ key: "reasoning", text: "Reasoning" });
  if (model.parameterSize) metadataItems.push({ key: "params", text: model.parameterSize });
  if (model.quantization) metadataItems.push({ key: "quant", text: model.quantization });
  if (model.sizeBytes) metadataItems.push({ key: "size", text: `${formatBytes(model.sizeBytes)} on disk` });
  if (model.loaded && model.expiresAt) metadataItems.push({ key: "expiry", text: describeExpiry(model.expiresAt) });

  return (
    <div className="border-t border-border px-4 py-3 first:border-t-0" data-testid="local-model-row" data-model-id={model.modelId}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 items-center gap-2">
            <ModelMark label={model.modelId} providerLabel={runtime.name} className="size-4" />
            <span className="min-w-0 truncate text-ui-base font-medium text-foreground" title={model.modelId}>
              {label}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {model.loaded ? (
              <Badge variant="default">{model.memoryBytes ? `Loaded · ${formatBytes(model.memoryBytes)}` : "Loaded"}</Badge>
            ) : management.load ? (
              <Badge variant="outline">Not loaded</Badge>
            ) : null}
            {memoryTotalBytes !== undefined && model.kind === "chat" ? (
              <ModelFitBadge fit={modelFitInput(model, memoryTotalBytes)} />
            ) : null}
            {model.kind === "embedding" ? <Badge variant="outline">Embedding</Badge> : null}
            {model.kind === "completion" ? <Badge variant="outline" title="Fill-in-the-middle completion model for editor autocomplete">FIM</Badge> : null}
            {model.kind === "chat" && model.supportsToolCall === false ? (
              <Badge variant="destructive">No tool calling</Badge>
            ) : null}
            {metadataItems.length > 0 ? (
              <span
                className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-ui-xs text-foreground-subtle"
                data-testid="local-model-metadata"
              >
                {metadataItems.map((item, index) => (
                  <span key={item.key} className="inline-flex items-center gap-1.5" title={item.title}>
                    {index > 0 ? <span aria-hidden="true">·</span> : null}
                    <span>{item.text}</span>
                  </span>
                ))}
              </span>
            ) : null}
          </div>
        </div>
        <ModelActions
          model={model}
          runtime={runtime}
          management={management}
          busy={busy}
          copySizes={copySizes}
          onConfigureLoad={() => setLoadOptionsOpen(true)}
          onCreateBusyChange={(creating) => {
            setBusy(creating ? "create" : null);
            if (creating) {
              setError(null);
              setNotice(null);
            }
          }}
          onCreatedModel={(createdModel) => {
            setNotice(`Created ${createdModel}. Add it to a provider with Fetch models to use it.`);
            onChanged();
          }}
          onUnload={() => void run("unload", () => providerSettingsService.unloadLocalModel(target))}
          onUseInChat={onUseInChat ? () =>
            void run("useInChat", async () => {
              const activated = await activateLocalRuntimeModelForChat({ service: providerSettingsService, runtime, model, locale });
              onUseInChat(activated.providerId, activated.modelId, label);
            }) : undefined}
          onLoad={(keepAlive) =>
            void run("load", () =>
              providerSettingsService.loadLocalModel(keepAlive === undefined ? target : { ...target, keepAlive }),
            )
          }
          onCopy={(contextTokens) =>
            void run("copy", async () => {
              const created = await providerSettingsService.createLocalModelContextCopy({ ...target, contextTokens });
              setNotice(`Created ${created.model}. Add it to a provider with Fetch models to use it.`);
            })
          }
          onDelete={() => void remove()}
        />
      </div>
      {loadOptionsOpen ? (
        <LmStudioLoadOptionsDialog
          model={model}
          modelOptions={runtime.models
            .filter((candidate) => candidate.kind === "chat" && candidate.modelId !== model.modelId)
            .map((candidate) => candidate.modelId)}
          baseUrl={runtime.baseUrl}
          loading={busy === "load"}
          error={error}
          cliAvailableForTarget={supportsLmStudioCliLoadOptions(runtime.baseUrl) && platform?.loadLmStudioCliModel !== undefined}
          cliUnavailableReason={
            !supportsLmStudioCliLoadOptions(runtime.baseUrl)
              ? "This endpoint accepts context length through REST. GPU offload, parallel predictions and idle TTL require LM Studio's local default server at http://127.0.0.1:1234."
              : platform?.loadLmStudioCliModel
                ? undefined
                : "LM Studio CLI options require the desktop's Main process and are unavailable in this app surface."
          }
          onClose={() => setLoadOptionsOpen(false)}
          onLoad={async ({ loadOptions, speculative }) => {
            const needsCli = speculative !== undefined ||
              loadOptions?.gpu !== undefined ||
              loadOptions?.parallel !== undefined ||
              loadOptions?.ttlSeconds !== undefined;
            const loaded = await run("load", () => {
              if (needsCli) {
                if (!platform?.loadLmStudioCliModel) {
                  return Promise.reject(new Error("LM Studio CLI load options are available only in the desktop app."));
                }
                return platform.loadLmStudioCliModel({
                  baseUrl: runtime.baseUrl,
                  model: model.modelId,
                  ...(loadOptions ? { loadOptions } : {}),
                  ...(speculative ? { speculative } : {}),
                });
              }
              return providerSettingsService.loadLocalModel({
                ...target,
                ...(loadOptions ? { lmStudioLoadOptions: loadOptions } : {}),
              });
            });
            if (loaded) setLoadOptionsOpen(false);
            return loaded;
          }}
        />
      ) : null}
      {busy === "load" ? (
        <p role="status" className="mt-2 text-ui-sm text-foreground-subtle">
          Loading into memory; a large model can take a minute.
        </p>
      ) : null}
      {busy === "create" ? (
        <p role="status" className="mt-2 text-ui-sm text-foreground-subtle">
          Creating a custom Ollama model…
        </p>
      ) : null}
      {busy === "copy" ? (
        <p role="status" className="mt-2 text-ui-sm text-foreground-subtle">
          Creating a copy that shares this model's weights…
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="mt-2 text-ui-sm text-foreground-subtle">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function ModelActions({
  model,
  runtime,
  management,
  busy,
  copySizes,
  onConfigureLoad,
  onCreateBusyChange,
  onCreatedModel,
  onUseInChat,
  onUnload,
  onLoad,
  onCopy,
  onDelete,
}: {
  model: LocalRuntimeModel;
  runtime: LocalRuntimeStatus;
  management: LocalRuntimeManagement;
  busy: Busy;
  copySizes: readonly number[];
  onConfigureLoad: () => void;
  onCreateBusyChange: (creating: boolean) => void;
  onCreatedModel: (model: string) => void;
  onUseInChat?: () => void;
  onUnload: () => void;
  onLoad: (keepAlive?: string) => void;
  onCopy: (contextTokens: number) => void;
  onDelete: () => void;
}) {
  const spinner = (action: Busy) =>
    busy === action ? <Loader2Icon data-icon="inline-start" className="animate-spin" /> : null;
  const chat = model.kind === "chat";
  return (
    <div className="flex items-center gap-1.5">
      {chat && onUseInChat ? (
        <Button type="button" variant="secondary" size="sm" disabled={busy !== null} data-testid="local-model-use-in-chat" onClick={onUseInChat}>
          {spinner("useInChat")}
          Use in chat
        </Button>
      ) : null}
      {model.loaded && management.unload ? (
        <Button type="button" variant="outline" size="sm" disabled={busy !== null} data-testid="local-model-unload" onClick={onUnload}>
          {spinner("unload")}
          Unload
        </Button>
      ) : null}
      {chat && management.loadKeepAlive ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size="sm" disabled={busy !== null} data-testid="local-model-load">
              {spinner("load")}
              {model.loaded ? "Keep loaded" : "Load"}
              <ChevronDownIcon data-icon="inline-end" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {KEEP_ALIVE_OPTIONS.map((option) => (
              <DropdownMenuItem key={option.value} data-testid={`local-model-load-${option.value}`} onSelect={() => onLoad(option.value)}>
                {option.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : chat && management.load && !model.loaded ? (
        <Button type="button" variant="outline" size="sm" disabled={busy !== null} data-testid="local-model-load" onClick={() => onLoad()}>
          {spinner("load")}
          Load
        </Button>
      ) : null}
      {chat && runtime.runtime === "ollama" ? (
        <OllamaModelfileEditorV153Row1100
          baseUrl={runtime.baseUrl}
          model={model}
          disabled={busy !== null}
          onBusyChange={onCreateBusyChange}
          onCreated={onCreatedModel}
        />
      ) : null}
      {chat && runtime.runtime === "lm-studio" && management.load ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy !== null || model.loaded}
          title={model.loaded ? "Unload this model before applying different load settings." : undefined}
          data-testid="local-model-configure-load"
          onClick={onConfigureLoad}
        >
          Configure load
        </Button>
      ) : null}
      {chat && management.contextCopy && copySizes.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy !== null}
              data-testid="local-model-context-copy"
              title="Ollama's OpenAI-compatible API cannot set the context length per request, so a copy with its own num_ctx is created. It shares this model's weights on disk."
            >
              {spinner("copy")}
              Larger context
              <ChevronDownIcon data-icon="inline-end" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {copySizes.map((size) => (
              <DropdownMenuItem key={size} data-testid={`local-model-context-copy-${size}`} onSelect={() => onCopy(size)}>
                {`Create copy with ${formatContextWindowTokens(size)} context`}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {management.delete && (runtime.runtime !== "llama.cpp" || model.deletable === true) ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={busy !== null}
          aria-label={`Delete ${model.modelId}`}
          data-testid="local-model-delete"
          onClick={onDelete}
        >
          {busy === "delete" ? (
            <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <Trash2Icon className="size-4" aria-hidden="true" />
          )}
        </Button>
      ) : null}
    </div>
  );
}
