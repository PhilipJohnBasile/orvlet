import type { CanonicalOpenSegmentIdentity } from "./event-normalizer.js";
import { ProductProjectionForkControlPatchesMethods } from "./product-projection-leaf-fork-control-patches.js";
import { recordedMessageTime } from "./recorded-message-time.js";
import type { SessionEvent } from "@orvlet/contracts";
import type {
  AssistantTextRow,
  ConversationDelta,
  TurnFailure,
  TurnHeaderRow,
  TurnWorkSegment,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionTurnRowsMethods extends ProductProjectionForkControlPatchesMethods {

  protected override upsertTurnHeader(
    event: SessionEvent,
    state: "completedSuccess" | "completedInterrupted" | "failed",
    activeMs?: number,
    historyRoundCount?: number,
    output?: unknown,
    failure?: TurnFailure,
  ): ConversationDelta[] {
    const row = this.turnHeaderForEvent(event);
    if (!row) return [];
    const endedAt = this.ms(event);
    return [
      {
        op: "row.upserted",
        row: {
          ...row,
          state,
          endedAt,
          recordedEndedAt: recordedMessageTime(event),
          ...(activeMs !== undefined ? { activeMs } : {}),
          ...(historyRoundCount !== undefined ? { historyRoundCount } : {}),
          ...(output !== undefined ? { structuredOutput: output } : {}),
          ...(state === "failed" && failure !== undefined ? { failure } : {}),
          ...(row.workSegments
            ? {
                workSegments: this.completeWorkSegments(row.workSegments, endedAt),
              }
            : {}),
        },
      },
    ];
  }

  protected override openGuidedWorkSegment(event: SessionEvent, triggerEntityId: string): ConversationDelta[] {
    const row = this.turnHeaderForEvent(event);
    if (!row || row.executionKind === "controlOnly") return [];
    const startedAt = this.ms(event);
    const existingSegments: TurnWorkSegment[] = row.workSegments ?? [
      {
        segmentId: `${row.turnId}:initial`,
        startedAt: row.startedAt,
      },
    ];
    // previous UI for the whole product turn Keeping only a shrinking state, accepted guide Only can
    // Insert as normal line, cannot restore independence workspace. The boundary must be broken by CLI The record, React Not to guess by neighbors.
    const workSegments = [
      ...this.completeWorkSegments(existingSegments, startedAt),
      {
        segmentId: triggerEntityId,
        triggerEntityId,
        startedAt,
      },
    ];
    return [{ op: "row.upserted", row: { ...row, workSegments } }];
  }

  protected override completeWorkSegments(
    segments: readonly TurnWorkSegment[],
    endedAt: number,
  ): TurnWorkSegment[] {
    return segments.map((segment, index) =>
      index === segments.length - 1 && segment.endedAt === undefined
        ? {
            ...segment,
            endedAt,
            activeMs: Math.max(0, endedAt - segment.startedAt),
          }
        : segment,
    );
  }

  protected override turnHeaderForEvent(event: SessionEvent): TurnHeaderRow | undefined {
    const rowId = this.turnHeaderRowIdByTurnId.get(this.turnIdOf(event));
    if (rowId === undefined) return undefined;
    const row = this.findRow(rowId);
    return row?.kind === "turnHeader" ? row : undefined;
  }

  protected override markStableForkAssistant(event: SessionEvent): ConversationDelta[] {
    const turnId = this.turnIdOf(event);
    const rows = this.snapshot.rows.window;
    const headerRowId = this.turnHeaderRowIdByTurnId.get(turnId);
    const headerIndex = headerRowId === undefined ? undefined : this.rowIndexById.get(headerRowId);
    const startIndex = headerIndex === undefined ? 0 : headerIndex + 1;
    let row: AssistantTextRow | undefined;
    // Performance problem root: old achieving every success turn Repeated and reversed the entire history rows, Cold recovery is accumulated
    // similarly O(turns * rows) Distribution and scanning. current turn It will only appear in itself header after that.
    for (let index = rows.length - 1; index >= startIndex; index -= 1) {
      const candidate = rows[index];
      if (candidate?.kind !== "assistantText" || candidate.turnId !== turnId) continue;
      row = candidate;
      break;
    }
    if (!row || !this.messageIdByRowId.has(row.rowId)) return [];
    return [
      {
        op: "row.upserted",
        row: {
          ...row,
          state: "complete",
          actions: { ...row.actions, canFork: true },
        },
      },
    ];
  }

  protected override isRunning(): boolean {
    const phase = this.snapshot.control.phase;
    return phase === "running" || phase === "prewarming";
  }

  protected override isMirroredSubagentToolEvent(event: SessionEvent): boolean {
    const payload = event.payload as unknown as Record<string, unknown>;
    // Bug The reason: child tool lifecycle Mirror to my father runtime, But it is not a father session The tool facts.
    // V4 The past mirror when normal ToolCallRow, causes main timeline Showing child of Read/Bash,
    // and give replayable snapshot It is also dirty row. The entire history of the tool should only be child topic and physically.
    return payload.source === "subagent";
  }

  protected override openAssistantSegments(): Partial<
    Record<"text" | "reasoning", CanonicalOpenSegmentIdentity>
  > {
    const segments: Partial<Record<"text" | "reasoning", CanonicalOpenSegmentIdentity>> = {};
    const text = this.openSegmentIdentity(this.streamingTextRowId);
    const reasoning = this.openSegmentIdentity(this.streamingReasoningRowId);
    if (text) segments.text = text;
    if (reasoning) segments.reasoning = reasoning;
    return segments;
  }

  protected override openSegmentIdentity(rowId: number | null): CanonicalOpenSegmentIdentity | null {
    if (rowId === null) return null;
    const entityId = this.entityIdByRowId.get(rowId);
    if (!entityId) return null;
    return {
      entityId,
      transcriptMessageId: this.messageIdByRowId.get(rowId) ?? null,
    };
  }
}
