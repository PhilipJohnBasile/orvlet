import { withoutMemoryWait } from "./product-projection-leaf-interaction-helpers.js";
import { ProductProjectionSubagentProjectionMethods } from "./product-projection-leaf-subagent-projection.js";
import type { SessionEvent } from "@orvlet/contracts";
import type {
  BackgroundWorkSummary,
  ConversationDelta,
  SubagentRow,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionSubagentEventsMethods extends ProductProjectionSubagentProjectionMethods {

  // ── subagent The mirror──
  // schema/UI There is already subagent row, but old reducer not consumed Subagent* The incident;
  // cold hydration Even the synthetic event cannot restore the underwrap. here to live/cold Sharing the same state machine.

  protected override onSubagentSpawned(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as Record<string, unknown>;
    const agentId = this.subagentAgentId(payload, event);
    const existing = this.findSubagentLifecycleRow(agentId, payload, event);
    if (existing) this.subagentRowIdByAgentId.set(agentId, existing.rowId);
    const childSessionId = this.stringPayload(payload, "childSessionId");
    const parentToolCallId = this.stringPayload(payload, "parentToolCallId");
    const resumedBackgroundWork = this.resumedSubagentBackgroundWorkDelta(
      event,
      payload,
      agentId,
      childSessionId,
    );
    if (
      existing?.status === "running" &&
      (!childSessionId || childSessionId === existing.childSessionId) &&
      (!parentToolCallId || parentToolCallId === existing.parentToolCallId) &&
      (payload.background !== true || existing.backgrounded === true)
    ) {
      const model = this.stringPayload(payload, "model");
      const mode = this.stringPayload(payload, "permissionMode");
      const named: ConversationDelta[] =
        (model && model !== existing.model) || (mode && mode !== existing.permissionMode)
          ? [{ op: "row.upserted", row: { ...existing, ...(model ? { model } : {}), ...(mode ? { permissionMode: mode } : {}) } }]
          : [];
      return resumedBackgroundWork ? [...named, resumedBackgroundWork] : named;
    }
    if (existing) {
      const row: SubagentRow = {
        ...existing,
        status: "running",
        summaryText:
          this.stringPayload(payload, "description") ??
          this.stringPayload(payload, "prompt") ??
          existing.summaryText,
        // resume The incident carries SendMessage call id, but parentToolCallId is row the creation of a point;
        // The existing curve point cannot be covered as a life cycle field UI no longer connected Agent and yeah.
        ...(!existing.parentToolCallId && parentToolCallId ? { parentToolCallId } : {}),
        ...(childSessionId ? { childSessionId } : {}),
        ...(this.stringPayload(payload, "model") ? { model: this.stringPayload(payload, "model") } : {}),
        ...(this.stringPayload(payload, "permissionMode") ? { permissionMode: this.stringPayload(payload, "permissionMode") } : {}),
        ...(payload.background === true ? { backgrounded: true as const } : {}),
        ...(payload.background === true ? { workId: agentId } : {}),
        startedAt: this.ms(event),
      };
      delete row.endedAt;
      return [
        { op: "row.upserted", row },
        ...(resumedBackgroundWork ? [resumedBackgroundWork] : []),
      ];
    }
    const row: SubagentRow = {
      ...this.rowBase(event, this.turnIdOf(event), agentId),
      kind: "subagent",
      ...(this.stringPayload(payload, "parentToolCallId")
        ? { parentToolCallId: this.stringPayload(payload, "parentToolCallId") }
        : {}),
      subagentType: this.stringPayload(payload, "agentType") ?? "subagent",
      ...(this.stringPayload(payload, "model") ? { model: this.stringPayload(payload, "model") } : {}),
        ...(this.stringPayload(payload, "permissionMode") ? { permissionMode: this.stringPayload(payload, "permissionMode") } : {}),
      status: "running",
      summaryText:
        this.stringPayload(payload, "description") ??
        this.stringPayload(payload, "summaryText") ??
        this.stringPayload(payload, "prompt") ??
        "",
      ...(this.stringPayload(payload, "childSessionId")
        ? { childSessionId: this.stringPayload(payload, "childSessionId") }
        : {}),
      ...(payload.background === true ? { backgrounded: true as const } : {}),
      ...(payload.background === true ? { workId: agentId } : {}),
      startedAt: this.ms(event),
    };
    this.subagentRowIdByAgentId.set(agentId, row.rowId);
    return [{ op: "row.appended", row }, ...(resumedBackgroundWork ? [resumedBackgroundWork] : [])];
  }

  protected override resumedSubagentBackgroundWorkDelta(
    event: SessionEvent,
    payload: Record<string, unknown>,
    agentId: string,
    childSessionId: string | undefined,
  ): ConversationDelta | undefined {
    // A team worker (TeamDispatch, specs/agent-teams.md) is also launched straight through the
    // subagent port, so it has no tracker BackgroundTaskStarted either.
    if (
      payload.background !== true ||
      (payload.resumed !== true && payload.teamWorker !== true) ||
      !childSessionId
    ) {
      return undefined;
    }

    // SendMessage resume Directly entering subagent port, not passed Agent tool executor,
    // Therefore it does not produce tracker of BackgroundTaskStarted. SubagentSpawned It is a single start of fact
    // Here at the same time V4 transaction Inside can be cancelled work, Avoid the introduction of a second failure.
    const previous = this.snapshot.backgroundWorks;
    const existing = previous.find((work) => work.workId === agentId);
    const title =
      this.stringPayload(payload, "description") ??
      this.stringPayload(payload, "prompt") ??
      existing?.title ??
      agentId;
    if (
      existing?.status === "running" &&
      existing.kind === "subagent" &&
      existing.title === title &&
      existing.childSessionId === childSessionId &&
      existing.cancellable === true
    ) {
      return undefined;
    }
    const next: BackgroundWorkSummary = {
      workId: agentId,
      kind: "subagent",
      title,
      status: "running",
      startedAt: this.ms(event),
      cancellable: true,
      anchorRowId: existing?.anchorRowId ?? null,
      childSessionId,
    };
    const backgroundWorks = existing
      ? previous.map((work) => (work.workId === agentId ? next : work))
      : [...previous, next];
    return { op: "state.updated", patch: { backgroundWorks } };
  }

  protected override onSubagentMessage(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as Record<string, unknown>;
    const row = this.findSubagentRow(this.subagentAgentId(payload, event));
    // Memory admission (specs/local-model-agent-aids.md): the row shows Waiting for memory.
    if (typeof payload.memoryWait === "boolean") {
      if (!row || payload.memoryWait === (row.memoryWait !== undefined)) return [];
      const { memoryWait: _previous, ...rest } = row;
      const next: SubagentRow = payload.memoryWait
        ? { ...rest, memoryWait: { startedAt: this.ms(event) } }
        : rest;
      return [{ op: "row.upserted", row: next }];
    }
    // Parallel request slots (specs/local-model-agent-aids.md): Waiting for a free slot.
    if (typeof payload.slotWait === "boolean") {
      if (!row || payload.slotWait === (row.slotWait !== undefined)) return [];
      const { slotWait: _previous, ...rest } = row;
      const next: SubagentRow = payload.slotWait ? { ...rest, slotWait: { startedAt: this.ms(event) } } : rest;
      return [{ op: "row.upserted", row: next }];
    }
    const append =
      this.stringPayload(payload, "summaryText") ??
      this.stringPayload(payload, "text") ??
      this.stringPayload(payload, "message");
    if (!row || !append) return [];
    return [{ op: "row.delta", rowId: row.rowId, path: "summaryText", append }];
  }

  protected override onSubagentStopped(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as Record<string, unknown>;
    const agentId = this.subagentAgentId(payload, event);
    const existing = this.findSubagentLifecycleRow(agentId, payload, event);
    const parentToolCallId = this.stringPayload(payload, "parentToolCallId");
    const status = this.mapSubagentStatus(this.stringPayload(payload, "status"));
    const summaryText =
      this.stringPayload(payload, "summaryText") ??
      this.stringPayload(payload, "result") ??
      this.stringPayload(payload, "error") ??
      this.stringPayload(payload, "description") ??
      existing?.summaryText ??
      "";
    const row: SubagentRow = existing
      ? {
          ...withoutMemoryWait(existing),
          status,
          summaryText,
          endedAt: this.ms(event),
          // resumed child The end is also the original Agent row, Only in the old row Repeated when the lack of point.
          ...(!existing.parentToolCallId && parentToolCallId ? { parentToolCallId } : {}),
          ...(this.stringPayload(payload, "childSessionId")
            ? { childSessionId: this.stringPayload(payload, "childSessionId") }
            : {}),
        }
      : {
          ...this.rowBase(event, this.turnIdOf(event), agentId),
          kind: "subagent",
          ...(this.stringPayload(payload, "parentToolCallId")
            ? {
                parentToolCallId: this.stringPayload(payload, "parentToolCallId"),
              }
            : {}),
          subagentType: this.stringPayload(payload, "agentType") ?? "subagent",
          status,
          summaryText,
          ...(this.stringPayload(payload, "childSessionId")
            ? { childSessionId: this.stringPayload(payload, "childSessionId") }
            : {}),
          ...(payload.background === true ? { backgrounded: true as const } : {}),
          ...(payload.background === true ? { workId: agentId } : {}),
          endedAt: this.ms(event),
        };
    this.subagentRowIdByAgentId.set(agentId, row.rowId);
    return [{ op: existing ? "row.upserted" : "row.appended", row }];
  }
}
