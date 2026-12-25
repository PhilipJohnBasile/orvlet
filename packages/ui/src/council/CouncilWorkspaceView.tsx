import { useMemo, useRef, useState } from "react";
import { BookCheck, Check, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { formatModelDisplayName, formatProviderDisplayName, isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  COUNCIL_PRESETS,
  type ComparisonOrigin,
  type CouncilSessionConfig,
  type CouncilWorkspaceRef,
  type DecisionId,
} from "@orvlet/shared/model-comparisons";
import { HYBRID_MODEL_ID } from "@orvlet/shared/hybrid-routing";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { PageShell } from "@/components/ui/page-shell.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useModelSelectionView } from "@/hooks/useModelSelectionView.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { CouncilDecisionLedgerView } from "./CouncilDecisionLedgerView.js";
import { CouncilSessionView } from "./CouncilSessionView.js";
import { CouncilSetupView, type CouncilModelChoice } from "./CouncilSetupView.js";
import type { CouncilDraft } from "./councilNavigation.js";
import { useCouncilSessions } from "./useCouncilSessions.js";
import { useDecisionLedger, useExternalAgentCouncilChoices } from "./useDecisionLedger.js";

interface CouncilWorkspaceViewProps {
  workspacePath: string;
  workspaceIdentity?: string;
  initialDraft?: CouncilDraft;
  onOpenModels?: () => void;
  onSendToChat: (markdown: string, target: CouncilWorkspaceRef, origin?: ComparisonOrigin) => void;
}

export function CouncilWorkspaceView({ workspacePath, workspaceIdentity, initialDraft, onOpenModels, onSendToChat }: CouncilWorkspaceViewProps) {
  const services = useOptionalServices();
  const service = services?.modelComparisonService ?? null;
  const platform = useOptionalPlatform();
  const confirm = useConfirmDialog();
  const [workspaceTab, setWorkspaceTab] = useState<"sessions" | "ledger">("sessions");
  const [setup, setSetup] = useState({ draft: initialDraft, key: 0 });
  const [activeId, setActiveId] = useState<string | null>(initialDraft?.comparisonId ?? null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [unsubmitted, setUnsubmitted] = useState<{ id: string; prompt: string } | null>(null);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const admitted = useRef(false);
  const { sessions, selected, listError, readError } = useCouncilSessions(service, activeId);
  const selection = selected?.view;
  const defaultWorkspace = { workspacePath, workspaceIdentity };
  const draftWorkspace = setup.draft?.workspace ?? defaultWorkspace;
  const runWorkspace = selection?.councilWorkspace ?? draftWorkspace;
  const remote = isRemoteWorkspaceIdentity(draftWorkspace.workspaceIdentity?.trim() ?? "");
  const canRun = Boolean(runWorkspace.workspacePath) && !isRemoteWorkspaceIdentity(runWorkspace.workspaceIdentity?.trim() ?? "");
  const decisions = useDecisionLedger(service, runWorkspace.workspacePath, runWorkspace.workspaceIdentity, !canRun);
  const externalAgentChoices = useExternalAgentCouncilChoices(services?.externalAgentService, remote);
  const { state: modelState } = useModelSelectionView(remote ? "" : draftWorkspace.workspacePath, undefined, remote ? undefined : draftWorkspace.workspaceIdentity);
  const choices = useMemo<CouncilModelChoice[]>(() => {
    if (modelState.status !== "ready") return externalAgentChoices;
    const directChoices = modelState.view.providers.flatMap((provider) => {
      const localProvider =
        provider.providerId === "orvlet-engine" ||
        provider.providerId === "ollama" ||
        provider.providerId === "lmstudio" ||
        provider.providerId === "mlx";
      return provider.models
        .filter((model) => model.config.enabled !== false && model.modelId !== HYBRID_MODEL_ID)
        .map((model) => ({
          id: `${provider.providerId}/${model.modelId}`,
          label: `${formatProviderDisplayName(provider.providerName || provider.providerId)} · ${formatModelDisplayName(model.modelId)}`,
          providerId: provider.providerId,
          local: localProvider,
        }));
    });
    return [...directChoices, ...externalAgentChoices];
  }, [modelState, externalAgentChoices]);
  const query = search.trim().toLowerCase();
  const shown = sessions.filter((session) => {
    const preset = session.councilPreset ? (COUNCIL_PRESETS[session.councilPreset]?.label ?? "") : "";
    return `${session.title} ${preset}`.toLowerCase().includes(query);
  });
  const today = new Date().setHours(0, 0, 0, 0);
  const groups = [
    { label: "Today", items: shown.filter(({ updatedAt }) => updatedAt >= today) },
    { label: "Earlier", items: shown.filter(({ updatedAt }) => updatedAt < today) },
  ];
  const unavailable = !service ? "Council is unavailable in this window." :
    remote || !draftWorkspace.workspacePath ? "Open a local project to convene a council." :
    modelState.status === "loading" ? "Loading enabled models…" :
    modelState.status === "error" ? "Could not load the configured models." : undefined;

  function newCouncil() {
    setWorkspaceTab("sessions");
    setSetup(({ key }) => ({ draft: undefined, key: key + 1 }));
    setActiveId(null);
    setUnsubmitted(null);
  }

  async function copyText(text: string, successMessage: string, failMessage: string) {
    try {
      if (!platform?.writeClipboardText) throw new Error("Clipboard unavailable.");
      await platform.writeClipboardText(text);
      toast(successMessage);
    } catch {
      toast(failMessage, { variant: "warning" });
    }
  }

  async function copy(markdown: string) {
    await copyText(markdown, "Council verdict copied.", "Could not copy the Council verdict.");
  }

  async function exportTextFile(text: string, suggestedName: string, savedMessage: string, copiedMessage: string, failMessage: string) {
    if (platform?.saveFile) {
      const bytes = new TextEncoder().encode(text);
      const result = await platform.saveFile({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), suggestedName });
      if (result.canceled) return;
      toast(result.success ? (result.path ? `${savedMessage} (${result.path})` : savedMessage) : (result.error || failMessage), result.success ? undefined : { variant: "warning" });
      return;
    }
    await copyText(text, copiedMessage, failMessage);
  }

  function exportLedgerMarkdown() {
    void perform(async (host) => {
      const { markdown } = await host.exportDecisionLedgerMarkdown(runWorkspace);
      await exportTextFile(markdown, "DECISION_LEDGER.md", "Exported DECISION_LEDGER.md.", "DECISION_LEDGER.md copied to clipboard.", "Could not export the Decision Ledger.");
    });
  }

  function exportClaimCapsule(decisionId: DecisionId) {
    void perform(async (host) => {
      const capsule = await host.exportDecisionClaimCapsule({ ...runWorkspace, decisionId });
      await exportTextFile(JSON.stringify(capsule, null, 2), `claim-capsule-${decisionId.toLowerCase()}.json`, `Exported Claim Capsule for ${decisionId}.`, `Claim Capsule for ${decisionId} copied to clipboard.`, `Could not export Claim Capsule for ${decisionId}.`);
    });
  }

  async function perform(action: (host: NonNullable<typeof service>) => Promise<unknown>): Promise<boolean> {
    if (!service || admitted.current) return false;
    admitted.current = true;
    setBusy(true);
    try {
      await action(service);
      return true;
    } catch (error) {
      toast(error instanceof Error ? error.message : "The Council action could not be completed.", { variant: "warning" });
      return false;
    } finally {
      admitted.current = false;
      setBusy(false);
    }
  }

  function start(config: CouncilSessionConfig, prompt: string) {
    if (unavailable) return;
    void perform(async (host) => {
      const created = await host.createComparison({
        mode: "side-by-side", models: config.seats.map(({ model }) => model), config,
        ...(setup.draft?.origin ? { origin: setup.draft.origin } : {}),
      });
      setUnsubmitted({ id: created.id, prompt });
      setActiveId(created.id);
      await host.sendPrompt({ comparisonId: created.id, prompt, ...draftWorkspace });
      setUnsubmitted(null);
    });
  }

  async function saveRename(comparisonId: string) {
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    const saved = await perform((host) => host.renameComparison({ comparisonId, title: trimmed }));
    if (saved) setRenamingId(null);
  }

  async function removeCouncil(comparisonId: string, title: string) {
    const label = title.trim() || "Untitled council";
    const confirmed = await confirm({
      title: `Delete “${label}”?`,
      description: `Delete “${label}”? Its prompts, delegate answers and Chair verdicts are removed from this Mac.`,
      confirmLabel: "Delete",
    });
    if (!confirmed) return;
    const removed = await perform((host) => host.deleteComparison({ comparisonId }));
    if (removed) {
      if (renamingId === comparisonId) setRenamingId(null);
      if (activeId === comparisonId) setActiveId(null);
    }
  }

  const showSessionsRail = sessions.length > 0 || activeId !== null || Boolean(listError) || decisions.length > 0;

  return (
    <div className="flex min-h-0 w-full flex-1 bg-background text-foreground" data-testid="council-workspace">
      {showSessionsRail ? (
      <aside aria-label="Saved councils" className="flex w-48 shrink-0 flex-col border-r border-border bg-sidebar md:w-60">
        <div className="space-y-2 border-b border-border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-ui-base font-medium">Council</h2>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={newCouncil}>
              <Plus className="size-4" aria-hidden /> New council
            </Button>
          </div>
          <SegmentedControl<"sessions" | "ledger">
            label="Council destination view"
            testId="council-workspace-tab"
            className="w-full"
            itemClassName="flex-1"
            value={workspaceTab}
            onValueChange={setWorkspaceTab}
            options={[
              { value: "sessions", label: "Sessions" },
              {
                value: "ledger",
                label: (
                  <span className="inline-flex items-center gap-1">
                    <BookCheck className="size-3.5" aria-hidden />
                    Ledger{decisions.length > 0 ? ` (${decisions.length})` : ""}
                  </span>
                ),
              },
            ]}
          />
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-2 size-4 text-foreground-subtle" aria-hidden />
            <Input aria-label="Search councils by title or preset" value={search} onChange={(event) => setSearch(event.target.value)}
              placeholder="Search councils" className="h-8 pl-7" />
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {listError ? <p role="alert" className="px-2 py-1 text-ui-sm text-destructive">Could not load saved councils.</p> : null}
          {shown.length ? groups.filter(({ items }) => items.length > 0).map(({ label, items }) => (
            <section key={label} aria-label={label} className="mb-2">
              <h3 className="px-2 py-1 text-ui-xs text-foreground-subtle">{label}</h3>
              <ul className="space-y-0.5">
                {items.map((session) => {
                  const title = session.title || "Untitled council";
                  const isRenaming = renamingId === session.id;
                  return (
                    <li key={session.id} data-testid={`council-session-row-${session.id}`}>
                      {isRenaming ? (
                        <form
                          className="flex items-center gap-1 rounded-md px-1.5 py-1"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void saveRename(session.id);
                          }}
                        >
                          <Input
                            aria-label={`New title for ${title}`}
                            data-testid={`council-rename-input-${session.id}`}
                            value={renameDraft}
                            disabled={busy}
                            autoFocus
                            className="h-7 flex-1 text-ui-base"
                            onChange={(event) => setRenameDraft(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") {
                                event.preventDefault();
                                setRenamingId(null);
                              }
                            }}
                          />
                          <Button type="submit" size="icon-xs" variant="ghost" disabled={busy || !renameDraft.trim()} aria-label="Save council title" data-testid={`council-rename-save-${session.id}`}>
                            <Check className="size-3.5" aria-hidden />
                          </Button>
                          <Button type="button" size="icon-xs" variant="ghost" disabled={busy} aria-label="Cancel rename" data-testid={`council-rename-cancel-${session.id}`} onClick={() => setRenamingId(null)}>
                            <X className="size-3.5" aria-hidden />
                          </Button>
                        </form>
                      ) : (
                        <div className={cn("group flex items-center gap-1 rounded-md px-1 py-0.5 hover:bg-hover", activeId === session.id && "bg-selected")}>
                          <button type="button" aria-current={workspaceTab === "sessions" && activeId === session.id ? "page" : undefined} disabled={busy}
                            className="min-w-0 flex-1 rounded-md px-1 py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => { setWorkspaceTab("sessions"); setActiveId(session.id); }}>
                            <span className="flex items-center gap-1.5">
                              <span className="truncate text-ui-base">{title}</span>
                              {session.latestDecisionId ? (
                                <Badge variant="outline" className="shrink-0 font-mono text-ui-xs tabular-nums">
                                  {session.latestDecisionId}
                                </Badge>
                              ) : null}
                            </span>
                            <span className="block truncate text-ui-xs text-foreground-subtle">
                              {session.councilProtocol === "cross-lab-5x5" ? "5×5 Cross-Lab" : (session.councilPreset ? (COUNCIL_PRESETS[session.councilPreset]?.label ?? "") : "")} · {session.turnCount} {session.turnCount === 1 ? "round" : "rounds"}
                            </span>
                          </button>
                          <div className="flex shrink-0 items-center gap-0.5 opacity-80 group-hover:opacity-100 focus-within:opacity-100">
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={busy}
                              aria-label={`Rename ${title}`}
                              data-testid={`council-rename-${session.id}`}
                              onClick={() => {
                                setRenamingId(session.id);
                                setRenameDraft(title);
                              }}
                            >
                              <Pencil className="size-3" aria-hidden />
                            </Button>
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={busy}
                              aria-label={`Delete ${title}`}
                              data-testid={`council-delete-${session.id}`}
                              onClick={() => void removeCouncil(session.id, title)}
                            >
                              <Trash2 className="size-3" aria-hidden />
                            </Button>
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )) : <p className="px-2 py-1 text-ui-sm text-foreground-subtle">{query ? "No matching councils." : "No saved councils yet."}</p>}
        </div>
      </aside>
      ) : null}
      <div
        className={cn(
          "@container min-w-0 flex-1",
          workspaceTab === "sessions" && activeId === null ? "flex min-h-0 flex-col overflow-hidden" : "overflow-y-auto",
        )}
      >
        {workspaceTab === "ledger" ? (
          <CouncilDecisionLedgerView
            entries={decisions}
            busy={busy}
            workspaceLabel={runWorkspace.workspacePath}
            onOpenSession={(comparisonId) => { setActiveId(comparisonId); setWorkspaceTab("sessions"); }}
            onExportMarkdown={exportLedgerMarkdown}
            onExportClaimCapsule={exportClaimCapsule}
            onSupersede={(decisionId, supersededByDecisionId) =>
              void perform((host) => host.supersedeDecision({ ...runWorkspace, decisionId, supersededByDecisionId }))
            }
          />
        ) : activeId === null ? (
          <CouncilSetupView key={setup.key} draft={setup.draft} choices={choices} busy={busy}
            unavailable={unavailable} onOpenModels={onOpenModels} onStart={start} />
        ) : selection?.councilConfig ? (
          <CouncilSessionView key={selection.id} busy={busy} session={selection} canRun={canRun}
            unsubmittedPrompt={unsubmitted?.id === selection.id ? unsubmitted.prompt : undefined}
            modelLabel={(model) => choices.find(({ id }) => id === model)?.label ?? model}
            onStop={() => void perform((host) => host.stopTurn({ comparisonId: selection.id }))}
            onChair={(turnId, chairModel, chairStrategy) => void perform((host) => host.runCouncil({
              ...runWorkspace,
              comparisonId: selection.id,
              turnId,
              chairModel,
              ...(chairStrategy ? { chairStrategy } : {}),
            }))}
            onApproveBallot={(turnId, motions) => void perform((host) => host.approveCrossLabBallot({
              ...runWorkspace,
              comparisonId: selection.id,
              turnId,
              motions,
            }))}
            onRetrySeat={(turnId, wave, seatId, useFallback) => void perform((host) => host.retryCrossLabSeat({
              ...runWorkspace,
              comparisonId: selection.id,
              turnId,
              wave,
              seatId,
              ...(useFallback ? { useFallback: true } : {}),
            }))}
            onRatifyDecision={(turnId) => void perform(async (host) => {
              const entry = await host.ratifyCrossLabDecision({ ...runWorkspace, comparisonId: selection.id, turnId });
              toast(`Recorded ${entry.decisionId} to the workspace Decision Ledger.`);
            })}
            onExportClaimCapsule={exportClaimCapsule}
            onOpenDecisionLedger={() => setWorkspaceTab("ledger")}
            onNext={(prompt) => perform((host) => host.sendPrompt({ ...runWorkspace, comparisonId: selection.id, prompt }))}
            onCopy={(markdown) => void copy(markdown)}
            onSendToChat={(markdown) => onSendToChat(markdown, runWorkspace, selection.origin)} />
        ) : (
          <PageShell><p role="status" className="text-ui-sm text-foreground-subtle">
            {readError || selected ? "This council could not be opened." : "Opening council…"}
          </p></PageShell>
        )}
      </div>
    </div>
  );
}
