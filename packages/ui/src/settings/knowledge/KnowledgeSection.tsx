// Settings → Knowledge (specs/knowledge-collections.md): the embeddings endpoint, the knowledge
// collections visible from the active workspace and a test search. The Local Host owns all state;
// this page holds drafts and the last listing only.
import { useEffect, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import type { KnowledgeEmbeddingView, KnowledgeScope, KnowledgeWorkspaceRef } from "@orvlet/shared";
import type { IKnowledgeService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { KnowledgeCollectionCard } from "@/settings/knowledge/KnowledgeCollectionCard.js";
import { KnowledgeRecipeWorkbench } from "@/settings/knowledge/KnowledgeRecipeWorkbench.js";
import { KnowledgeTestSearch } from "@/settings/knowledge/KnowledgeTestSearch.js";
import { KnowledgeRetrievalSettingsForm } from "@/settings/knowledge/KnowledgeRetrievalSettingsForm.js";
import { errorText, useKnowledgeCollections } from "@/settings/knowledge/useKnowledgeCollections.js";
import { KnowledgeMacSources, useKnowledgeMacSources } from "@/settings/knowledge/KnowledgeMacSources.js";
import { useSpotlightKnowledgeCollectionFocus } from "@/spotlight/spotlightKnowledgeFocus.js";

type EmbeddingProviderChoice = "off" | "openai-compatible" | "orvlet-engine";

function providerOf(embedding: KnowledgeEmbeddingView): EmbeddingProviderChoice {
  if (!embedding.configured) return "off";
  return embedding.provider ?? "openai-compatible";
}

function EmbeddingsSettings({ service, embedding }: { service: IKnowledgeService; embedding: KnowledgeEmbeddingView }) {
  const endpointConfigured = embedding.configured && providerOf(embedding) === "openai-compatible";
  const [provider, setProvider] = useState<EmbeddingProviderChoice>(providerOf(embedding));
  const [baseUrl, setBaseUrl] = useState(endpointConfigured ? (embedding.baseUrl ?? "") : "");
  const [model, setModel] = useState(endpointConfigured ? (embedding.model ?? "") : "");
  const [keyDraft, setKeyDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const savedProvider = providerOf(embedding);
  useEffect(() => setProvider(savedProvider), [savedProvider]);
  useEffect(() => setBaseUrl(endpointConfigured ? (embedding.baseUrl ?? "") : ""), [endpointConfigured, embedding.baseUrl]);
  useEffect(() => setModel(endpointConfigured ? (embedding.model ?? "") : ""), [endpointConfigured, embedding.model]);

  const run = async (operation: () => Promise<unknown>, success: string, failure: string) => {
    setBusy(true);
    try {
      await operation();
      toast(success);
    } catch (error) {
      // Never log or show the key; the error comes from validation or the credential store.
      toast(`${failure}: ${errorText(error)}`, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const turnOff = () =>
    void run(() => service.setEmbeddingConfig({ config: null }), "Embeddings turned off.", "Could not turn off embeddings");
  const dirty =
    savedProvider !== "openai-compatible" ||
    baseUrl.trim() !== (embedding.baseUrl ?? "") ||
    model.trim() !== (embedding.model ?? "");
  const engineSaved = savedProvider === "orvlet-engine";
  return (
    <SettingsSubsection
      title="Embeddings"
      description="Optional. With embeddings, search also ranks passages by meaning; without them, search matches keywords only. Use an OpenAI-compatible endpoint (for example Ollama, LM Studio or llama.cpp on this Mac) or the Orvlet Engine. Passages are sent to the chosen provider when they are indexed, and each query when you search."
    >
      <SettingsRow
        label="Provider"
        description={embedding.configured ? (embedding.problem ?? "Search ranks passages by keywords and meaning.") : "Keyword search only."}
        control={
          <Select value={provider} onValueChange={(value) => setProvider(value as EmbeddingProviderChoice)}>
            <SelectTrigger aria-label="Embeddings provider" className="w-56 min-w-0 justify-between">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="off">Off</SelectItem>
              <SelectItem value="openai-compatible">OpenAI-compatible endpoint</SelectItem>
              {embedding.engineAvailable || engineSaved ? <SelectItem value="orvlet-engine">Orvlet Engine</SelectItem> : null}
            </SelectContent>
          </Select>
        }
      />
      {provider === "off" && embedding.configured ? (
        <SettingsRow
          label="Turn off embeddings"
          description="Search goes back to keywords only. Stored vectors are kept but not used."
          control={
            <Button type="button" variant="outline" disabled={busy} onClick={turnOff}>
              Turn off
            </Button>
          }
        />
      ) : null}
      {provider === "orvlet-engine" ? (
        <SettingsRow
          label="Embedding model"
          description={
            engineSaved
              ? embedding.problem
                ? embedding.problem
                : `Uses ${embedding.model ?? "the chosen model"}, the model chosen in Settings → Model library → Use for embeddings. Indexing starts the Orvlet Engine when needed; it never downloads a model. After choosing another model there, press Reindex on each collection.`
              : "Uses the model chosen in Settings → Model library → Use for embeddings. Saving embeds the passages of every collection that do not have vectors from that model yet, which starts the Orvlet Engine."
          }
          controlLayout="wide"
          control={
            engineSaved ? null : (
              <Button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(
                    () => service.setEmbeddingConfig({ config: { provider: "orvlet-engine" } }),
                    "Embeddings use the Orvlet Engine.",
                    "Could not use the Orvlet Engine",
                  )
                }
              >
                Use Orvlet Engine
              </Button>
            )
          }
        />
      ) : null}
      {provider === "openai-compatible" ? (
        <>
          <SettingsRow
            label="Endpoint"
            description={
              endpointConfigured
                ? embedding.localEndpoint
                  ? "On this Mac or your local network; no API key is needed."
                  : "Not on this Mac or your local network; an API key is required."
                : "Enter the endpoint URL and the embedding model."
            }
            controlLayout="wide"
            control={
              <div className="flex gap-2">
                <Input
                  value={baseUrl}
                  placeholder="http://127.0.0.1:11434/v1"
                  aria-label="Embeddings endpoint URL"
                  className="font-mono"
                  onChange={(event) => setBaseUrl(event.currentTarget.value)}
                />
                <Input
                  value={model}
                  placeholder="Model"
                  aria-label="Embedding model"
                  className="w-36 font-mono"
                  onChange={(event) => setModel(event.currentTarget.value)}
                />
              </div>
            }
          />
          <SettingsRow
            label="Use this endpoint"
            description="Saving embeds the passages of every collection that do not have vectors from this model yet."
            control={
              <Button
                type="button"
                disabled={busy || !dirty || !baseUrl.trim() || !model.trim()}
                onClick={() =>
                  void run(
                    () => service.setEmbeddingConfig({ config: { baseUrl: baseUrl.trim(), model: model.trim() } }),
                    "Embeddings endpoint saved.",
                    "Could not save the endpoint",
                  )
                }
              >
                Save
              </Button>
            }
          />
          <SettingsRow
            label="API key"
            description={
              embedding.hasApiKey
                ? "Saved in the credential store. Enter a new key to replace it."
                : "Only needed for endpoints outside your network. The key is kept in the credential store and never shown again."
            }
            controlLayout="wide"
            control={
              <div className="flex gap-2">
                <Input
                  type="password"
                  autoComplete="off"
                  value={keyDraft}
                  placeholder={embedding.hasApiKey ? "Saved" : "API key"}
                  aria-label="Embeddings API key"
                  onChange={(event) => setKeyDraft(event.currentTarget.value)}
                />
                <Button
                  type="button"
                  disabled={busy || !keyDraft.trim()}
                  onClick={() =>
                    void run(() => service.setEmbeddingApiKey({ apiKey: keyDraft.trim() }), "API key saved.", "Could not save the API key").then(() =>
                      setKeyDraft(""),
                    )
                  }
                >
                  Save key
                </Button>
                {embedding.hasApiKey ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void run(() => service.setEmbeddingApiKey({ apiKey: null }), "API key removed.", "Could not remove the API key")}
                  >
                    Remove key
                  </Button>
                ) : null}
              </div>
            }
          />
        </>
      ) : null}
    </SettingsSubsection>
  );
}

function NewCollectionForm({
  service,
  workspace,
  canUseProjectScope,
}: {
  service: IKnowledgeService;
  workspace: KnowledgeWorkspaceRef | null;
  canUseProjectScope: boolean;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [scope, setScope] = useState<KnowledgeScope>(canUseProjectScope ? "workspace" : "global");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!canUseProjectScope) setScope("global");
  }, [canUseProjectScope]);

  const create = async () => {
    setBusy(true);
    try {
      await service.createCollection({ workspace, name: name.trim(), description: description.trim(), scope });
      setName("");
      setDescription("");
    } catch (error) {
      toast(`Could not create the collection: ${errorText(error)}`, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 px-4 py-3" data-testid="knowledge-new-collection">
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_11rem]">
        <Input
          value={name}
          placeholder="Name"
          aria-label="New collection name"
          className="w-full"
          maxLength={80}
          onChange={(event) => setName(event.currentTarget.value)}
        />
        <Select value={scope} onValueChange={(value) => setScope(value as KnowledgeScope)}>
          <SelectTrigger aria-label="Collection scope" className="w-full min-w-0 justify-between">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {canUseProjectScope ? <SelectItem value="workspace">This project</SelectItem> : null}
            <SelectItem value="global">All projects</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <Input
        value={description}
        placeholder="What it contains (helps the agent choose it)"
        aria-label="New collection description"
        className="w-full"
        maxLength={500}
        onChange={(event) => setDescription(event.currentTarget.value)}
      />
      <div className="flex justify-end">
        <Button type="button" disabled={busy || !name.trim()} onClick={() => void create()}>
          <Plus className="size-3.5" />
          New collection
        </Button>
      </div>
    </div>
  );
}

export function KnowledgeSection({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: "project" | "conversation";
}) {
  const workspace = useMemo<KnowledgeWorkspaceRef | null>(
    () =>
      workspacePath
        ? { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) }
        : null,
    [workspaceIdentity, workspacePath],
  );
  const { service, listing, error } = useKnowledgeCollections(workspace);
  const mac = useKnowledgeMacSources(service, workspace);
  const collections = listing?.collections ?? [];
  const focusedCollectionId = useSpotlightKnowledgeCollectionFocus(collections);
  if (!service) {
    return <div className="text-ui-base text-foreground-subtle">Knowledge collections are not available on this host.</div>;
  }
  const canUseProjectScope = Boolean(workspace) && workspacePurpose !== "conversation" && listing?.remoteWorkspace !== true;
  const searchableMacSources = (mac.listing?.sources ?? []).filter((source) => source.state === "ready" && source.items > 0);

  return (
    <div className="space-y-8" data-testid="settings-knowledge">
      <p className="text-ui-base leading-6 text-foreground-subtle">
        Knowledge collections are folders and files on this Mac that Orvlet indexes locally so the agent can search them
        with the KnowledgeSearch tool and cite what it finds. The index stays in Orvlet’s data folder. Files that may
        contain secrets, such as .env files and private keys, are never indexed.
      </p>
      {listing?.storeError ? <div className="text-ui-base text-destructive">{listing.storeError}</div> : null}
      {error ? <div className="text-ui-base text-destructive">{error}</div> : null}
      {listing?.remoteWorkspace ? (
        <div className="text-ui-base text-foreground-subtle">
          Knowledge collections for remote projects are not supported. Collections for all projects are listed below.
        </div>
      ) : null}

      <div className="min-w-0 space-y-3">
        <div>
          <h3 className="text-ui-lg font-semibold text-foreground">Collections</h3>
          <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
            {workspace && canUseProjectScope
              ? "Collections of this project and collections for all projects."
              : "Collections for all projects."}
          </p>
        </div>
        <SettingsGroupCard>
          {collections.length === 0 && listing ? (
            <div className="px-4 py-3 text-ui-base text-foreground-subtle">No knowledge collections yet.</div>
          ) : null}
          {collections.map((collection) => (
            <KnowledgeCollectionCard key={collection.id} collection={collection} service={service} workspace={workspace} embedding={listing?.embedding} highlighted={focusedCollectionId === collection.id} />
          ))}
          <div className="border-t border-border">
            <NewCollectionForm service={service} workspace={workspace} canUseProjectScope={canUseProjectScope} />
          </div>
        </SettingsGroupCard>
      </div>

      {mac.listing ? <KnowledgeMacSources service={service} workspace={listing?.remoteWorkspace ? null : workspace} listing={mac.listing} reload={mac.reload} /> : null}
      {mac.error ? <div className="text-ui-base text-destructive">{mac.error}</div> : null}

      {collections.length > 0 || searchableMacSources.length > 0 ? (
        <div className="min-w-0 space-y-3">
          <div>
            <h3 className="text-ui-lg font-semibold text-foreground">Test search</h3>
            <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
              The same search the agent runs, with the citations it receives.
            </p>
          </div>
          <SettingsGroupCard>
            <KnowledgeTestSearch service={service} workspace={listing?.remoteWorkspace ? null : workspace} collections={collections} macSources={searchableMacSources} />
          </SettingsGroupCard>
        </div>
      ) : null}

      {collections.length > 0 && !listing?.remoteWorkspace ? (
        <div className="min-w-0 space-y-3">
          <div>
            <h3 className="text-ui-lg font-semibold text-foreground">Compare chunking</h3>
            <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
              Score four ways of cutting your documents into passages against your own questions. Nothing is re-indexed or changed.
            </p>
          </div>
          <SettingsGroupCard>
            <KnowledgeRecipeWorkbench service={service} collections={collections} />
          </SettingsGroupCard>
        </div>
      ) : null}

      {listing ? <EmbeddingsSettings service={service} embedding={listing.embedding} /> : null}
      {workspace && canUseProjectScope ? (
        <KnowledgeRetrievalSettingsForm key={`${workspace.workspaceIdentity ?? ""}:${workspace.workspacePath}`} service={service} workspace={workspace} />
      ) : null}
    </div>
  );
}
