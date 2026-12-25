// Row 3229 (specs/multi-ai-chat.md): start a Room, Compare or Council from the open conversation with its history as input,
// watch it here, and bring its result back to that conversation's message box. The Local Host owns the room or comparison;
// this dialog owns only the form and the ids of what it started.
import { useMemo, useState } from "react";
import { COUNCIL_PRESETS, type CouncilPresetId } from "@orvlet/shared/model-comparisons";
import type { CouncilDraft } from "@/council/councilNavigation.js";
import { createRoomConfigFromPreset, type RoomConfig, type RoomScope } from "@orvlet/shared/model-rooms";
import { formatModelDisplayName, isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Label } from "@/components/ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useExternalAgentCatalog } from "@/external-agents/useExternalAgentCatalog.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { attemptModelOptions } from "@/attempts/RunAttemptsDialog.js";
import type { ConversationExportEntry } from "@/lib/conversationExport.js";
import { buildCompareBringBack, buildConversationSeed, buildRoomBringBack } from "@/lib/conversationBridge.js";
import { logger } from "@/logger.js";
import { useRoom } from "@/rooms/useRooms.js";
import { requestOpenRoom } from "@/rooms/roomsEvents.js";
import { dispatchComposerAppend } from "@/v4/composer/composerQuoteInsert.js";
import { useBridgeComparison } from "@/conversation-bridge/useBridgeComparison.js";

export type BridgeKind = "room" | "compare" | "council";

const KIND_LABELS: Record<BridgeKind, string> = { room: "Room", compare: "Compare", council: "Council" };
const KIND_HELP: Record<BridgeKind, string> = {
  room: "The models discuss the conversation with each other, a few turns, with no tools.",
  compare: "Every model answers the question on its own, side by side.",
  council: "Every model answers on its own, then a chair model gives a verdict.",
};

export interface ConversationBridgeDialogProps {
  sessionId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  title: string;
  getEntries: () => ConversationExportEntry[];
  onClose: () => void;
  onOpenCouncil?: (draft: CouncilDraft) => void;
  onOpenRoom?: (roomId: string) => void;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

export function ConversationBridgeDialog(props: ConversationBridgeDialogProps) {
  const { sessionId, workspaceKey, workspacePath, workspaceIdentity, title, getEntries, onClose, onOpenRoom, onOpenCouncil } = props;
  const base = useOptionalBaseWorkspaceServices();
  const roomService = base?.roomService ?? null;
  const comparisonService = useOptionalServices()?.modelComparisonService ?? null;
  const modelRead = useModelSelectionServiceView(base?.modelSelectionService ?? null);
  const view = modelRead.state.status === "ready" ? modelRead.state.view : null;
  const agentCatalog = useExternalAgentCatalog({ workspacePath, workspaceIdentity });
  const options = useMemo(() => [
    ...attemptModelOptions(view),
    ...(agentCatalog.result?.agents ?? []).filter((agent) => agent.installed && !agent.disabled && !agent.blockedReason && agent.protocol === "pi-rpc" && (agent.args?.length ?? 0) === 0).map((agent) => ({ value: `external-agent\u0000${agent.id}`, label: `${agent.title} (text only)`, selection: { providerId: "external-agent", modelId: agent.id } })),
  ], [view, agentCatalog.result]);
  const remote = isRemoteWorkspaceIdentity(workspaceIdentity?.trim() ?? "");
  const [kind, setKind] = useState<BridgeKind>("room");
  const [chosen, setChosen] = useState<string[]>([]);
  const [chair, setChair] = useState("");
  const [preset, setPreset] = useState<CouncilPresetId>("decision");
  const [question, setQuestion] = useState("");
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [comparisonId, setComparisonId] = useState<string | null>(null);
  const { room } = useRoom(roomService, roomId);
  const comparison = useBridgeComparison(comparisonService, comparisonId, kind === "council" ? chair : null, workspacePath, workspaceIdentity);
  const ids = options.map((option) => `${option.selection.providerId}/${option.selection.modelId}`);
  const councilWorkspace = kind === "council" && Boolean(onOpenCouncil);
  const canStart = !pending && !roomId && !comparisonId && (councilWorkspace || (question.trim().length > 0 && chosen.length >= 2 && (kind !== "council" || chair !== ""))) && !remote;
  const available = kind === "room" ? Boolean(roomService) : Boolean(comparisonService);

  const toggle = (id: string, checked: boolean) => setChosen((current) => (checked ? [...current, id] : current.filter((entry) => entry !== id)));

  const start = async () => {
    if (!canStart) return;
    setPending(true);
    setProblem(null);
    try {
      if (kind === "council" && onOpenCouncil) {
        const prompt = question.trim() ? buildConversationSeed(getEntries(), question, { title }).text : undefined;
        onOpenCouncil({ preset, prompt, origin: { sessionId, workspaceKey },
          workspace: { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) } });
        onClose();
        return;
      }
      const seed = buildConversationSeed(getEntries(), question, { title });
      if (kind === "room") {
        if (!roomService) throw new Error("Rooms are not available in this window.");
        const scope: RoomScope = { kind: "project", workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) };
        const selections = options.filter((option) => chosen.includes(`${option.selection.providerId}/${option.selection.modelId}`)).map((option) => option.selection);
        const blank = createRoomConfigFromPreset("blank", selections, scope, seed.text);
        if (!blank) throw new Error("Choose at least two models.");
        const config: RoomConfig = {
          ...blank,
          title: `About: ${title.trim().slice(0, 100) || "this conversation"}`,
          participants: selections.map((selection, index) => ({ ...blank.participants[0]!, id: `p${index + 1}`, name: formatModelDisplayName(selection.modelId), colorIndex: index % 9, selection })),
          limits: { ...blank.limits, maxTurns: Math.max(4, selections.length * 2) },
          origin: { sessionId, workspaceKey },
        };
        const created = await roomService.createRoom({ config });
        setRoomId(created.roomId);
        await roomService.controlRoom({ roomId: created.roomId, action: "run" });
      } else {
        if (!comparisonService) throw new Error("Comparisons are not available in this window.");
        const created = await comparisonService.createComparison({ mode: "side-by-side", models: chosen, title: `About: ${title.trim().slice(0, 100) || "this conversation"}`, origin: { sessionId, workspaceKey } });
        setComparisonId(created.id);
        await comparisonService.sendPrompt({ comparisonId: created.id, prompt: seed.text, workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) });
      }
    } catch (error) {
      logger.warn("[conversation-bridge] could not start", error);
      setProblem(errorText(error));
    } finally {
      setPending(false);
    }
  };

  const result = kind === "room" ? (room ? buildRoomBringBack(room) : null) : comparison.view ? buildCompareBringBack(comparison.view) : null;
  const settled = kind === "room" ? room?.run.status === "finished" || room?.run.status === "stopped" : comparison.settled;
  const bringBack = () => {
    if (!result) return;
    const accepted = dispatchComposerAppend({ targetSessionId: sessionId, workspaceKey, markdown: result });
    toast(accepted ? "Added to the conversation's message box. It goes out with your next message." : "Open the conversation to bring this back.");
    if (accepted) onClose();
  };
  const running = Boolean(roomId || comparisonId) && !settled;

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-w-2xl" data-testid="conversation-bridge-dialog">
        <DialogHeader>
          <DialogTitle>Ask other AIs about this conversation</DialogTitle>
          <DialogDescription>
            The conversation so far goes to the models you choose, up to a size limit, newest messages first. Nobody runs tools. Private shell turns stay out and secrets are masked.
          </DialogDescription>
        </DialogHeader>
        {remote ? <p className="text-ui-base text-foreground-subtle" data-testid="conversation-bridge-remote">Rooms and comparisons run on this Mac only. Open a local project.</p> : null}
        <div className="flex gap-2" role="radiogroup" aria-label="Kind">
          {(Object.keys(KIND_LABELS) as BridgeKind[]).map((candidate) => (
            <Button key={candidate} type="button" size="sm" variant={kind === candidate ? "selected" : "outline"} role="radio" aria-checked={kind === candidate} disabled={Boolean(roomId || comparisonId)} onClick={() => setKind(candidate)} data-testid={`conversation-bridge-kind-${candidate}`}>
              {KIND_LABELS[candidate]}
            </Button>
          ))}
        </div>
        <p className="text-ui-sm text-foreground-subtle">{KIND_HELP[kind]}</p>
        {!councilWorkspace ? <div className="max-h-40 space-y-1 overflow-y-auto" data-testid="conversation-bridge-models">
          {options.map((option, index) => (
            <label key={option.value} className="flex items-center gap-2 text-ui-base">
              <Checkbox checked={chosen.includes(ids[index]!)} onCheckedChange={(checked) => toggle(ids[index]!, checked === true)} disabled={Boolean(roomId || comparisonId)} aria-label={option.label} />
              {option.label}
            </label>
          ))}
        </div> : null}
        {councilWorkspace ? (
          <div className="space-y-1">
            <Label htmlFor="bridge-council-preset">Council preset</Label>
            <Select value={preset} onValueChange={(value) => setPreset(value as CouncilPresetId)}>
              <SelectTrigger id="bridge-council-preset"><SelectValue /></SelectTrigger>
              <SelectContent>{(Object.keys(COUNCIL_PRESETS) as CouncilPresetId[]).map((id) => (
                <SelectItem key={id} value={id}>{COUNCIL_PRESETS[id].label}</SelectItem>
              ))}</SelectContent>
            </Select>
          </div>
        ) : kind === "council" ? (
          <div className="space-y-1">
            <Label>Chair</Label>
            <Select value={chair} onValueChange={setChair} disabled={Boolean(comparisonId)}>
              <SelectTrigger data-testid="conversation-bridge-chair"><SelectValue placeholder="Choose the chair model" /></SelectTrigger>
              <SelectContent>{options.map((option, index) => <SelectItem key={option.value} value={ids[index]!}>{option.label}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        ) : null}
        <Textarea aria-label="Question" placeholder="What should they look at?" value={question} onChange={(event) => setQuestion(event.target.value)} disabled={Boolean(roomId || comparisonId)} data-testid="conversation-bridge-question" />
        {problem ? <p className="text-ui-sm text-destructive" role="alert" data-testid="conversation-bridge-problem">{problem}</p> : null}
        {roomId || comparisonId ? (
          <div className="max-h-56 overflow-y-auto rounded-md border border-border p-3 text-ui-sm" data-testid="conversation-bridge-result" data-settled={settled ? "true" : "false"}>
            {result ? <pre className="whitespace-pre-wrap font-sans">{result}</pre> : <span className="text-foreground-subtle">{running ? "Working…" : "Nothing to bring back yet."}</span>}
          </div>
        ) : null}
        <DialogFooter>
          {roomId && onOpenRoom ? <Button type="button" variant="outline" onClick={() => { requestOpenRoom(roomId); onOpenRoom(roomId); onClose(); }} data-testid="conversation-bridge-open-room">Open in Rooms</Button> : null}
          <Button type="button" variant="outline" onClick={onClose}>Close</Button>
          {roomId || comparisonId ? (
            <Button type="button" disabled={!result || !settled} onClick={bringBack} data-testid="conversation-bridge-bring-back">Bring back to conversation</Button>
          ) : (
            <Button type="button" disabled={!canStart || !available} onClick={() => void start()} data-testid="conversation-bridge-start">{councilWorkspace ? (question.trim() ? "Convene council" : "Open in Council") : `Start ${KIND_LABELS[kind]}`}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
