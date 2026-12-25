// Streaming voice tool-call gating (ledger row 1970; specs/voice-conversation.md, "Streaming tool-call
// gating"). Pure: time and timers are injected.
export type VoiceCallRisk = "read_only" | "reversible" | "irreversible";

export const VOICE_GATE_QUIET_MS = 700;

export interface VoiceGateTimers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface VoiceGatedCall {
  id: string;
  risk: VoiceCallRisk;
  /** The transcript the call was launched from. */
  basis: string;
  /** True when `basis` is the final transcript. */
  final: boolean;
  run(): void;
  onCancelled?(): void;
  onStale?(): void;
}

export const globalVoiceGateTimers: VoiceGateTimers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type VoiceGateOutcome = "ran" | "pending" | "cancelled";

export function normalizeVoiceRequest(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/gu, " ").trim();
}

export function createVoiceCallGate(options: { timers: VoiceGateTimers; quietMs?: number }) {
  const quietMs = options.quietMs ?? VOICE_GATE_QUIET_MS;
  const pending = new Map<string, VoiceGatedCall>();
  const ranEarly = new Map<string, VoiceGatedCall>();
  let latestPartial = "";
  let timer: unknown = null;

  const clearTimer = () => {
    if (timer !== null) options.timers.clearTimeout(timer);
    timer = null;
  };

  const settle = (text: string, isFinal: boolean) => {
    const stable = normalizeVoiceRequest(text);
    for (const [id, call] of [...pending]) {
      if (call.risk === "irreversible" && !isFinal) continue;
      pending.delete(id);
      if (normalizeVoiceRequest(call.basis) !== stable) {
        call.onCancelled?.();
        continue;
      }
      call.run();
      if (!isFinal) ranEarly.set(id, call);
    }
  };

  const arm = () => {
    clearTimer();
    timer = options.timers.setTimeout(() => {
      timer = null;
      settle(latestPartial, false);
    }, quietMs);
  };

  return {
    submit(call: VoiceGatedCall): VoiceGateOutcome {
      if (call.final || call.risk === "read_only") {
        call.run();
        return "ran";
      }
      pending.set(call.id, call);
      latestPartial = call.basis;
      arm();
      return "pending";
    },
    onPartial(text: string): void {
      latestPartial = text;
      if (pending.size > 0) arm();
    },
    onFinal(text: string): void {
      clearTimer();
      const stable = normalizeVoiceRequest(text);
      for (const [id, call] of [...ranEarly]) {
        ranEarly.delete(id);
        if (normalizeVoiceRequest(call.basis) !== stable) call.onStale?.();
      }
      settle(text, true);
      latestPartial = "";
    },
    cancelAll(): void {
      clearTimer();
      for (const call of pending.values()) call.onCancelled?.();
      pending.clear();
      ranEarly.clear();
      latestPartial = "";
    },
    pendingCount: () => pending.size,
  };
}
