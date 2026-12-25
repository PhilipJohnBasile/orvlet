// The redraw loop around local speech output guards (specs/local-speech-output-guards-row-2024.md).
// One attempt is a callback that renders and decodes a WAV; this module measures it, applies the
// decision table, and enforces both hard bounds. It never retries a failed or cancelled render.
import type { LocalSpeechRenderedRoute, LocalSpeechResult, SpeechOutputGuardReport } from "@orvlet/shared";
import {
  analyzeSpeechWav,
  attemptReport,
  decodeSpeechWav,
  describeGuardReason,
  emptyGuardReport,
  evaluateSpeechTake,
  expectedSpeechSeconds,
  type SpeechOutputGuardSettings,
} from "./speechOutputGuard.js";

export type SpeechRenderAttempt =
  | {
      ok: true;
      audio: Uint8Array;
      route: LocalSpeechRenderedRoute;
      seconds: number;
      sampleRate: number;
      wavSha256?: string;
      wallTimeSeconds?: number;
      elapsedSeconds?: number;
      loadSeconds?: number;
      realTimeFactor?: number;
      deterministic?: boolean;
      espeakFallback?: boolean;
    }
  | { ok: false; message: string; code?: string; cancelled?: boolean };

export interface GuardedSpeechInput {
  spokenText: string;
  settings: SpeechOutputGuardSettings;
  droppedControls: string[];
  allowedControls: string[];
  referencePitchHz: number | null;
  now: () => number;
  render(attempt: number, text: string): Promise<SpeechRenderAttempt>;
}

function failureMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}

/** Render once, then redraw the whole reply while the decision says so and both bounds allow it. */
export async function renderGuardedSpeech(input: GuardedSpeechInput): Promise<LocalSpeechResult> {
  const report = emptyGuardReport(input.droppedControls, input.allowedControls);
  const startedAt = input.now();
  const expectedSeconds = expectedSpeechSeconds(input.spokenText);
  for (let attempt = 1; ; attempt += 1) {
    const rendered = await input.render(attempt, input.spokenText);
    if (!rendered.ok) return { ...rendered, guard: report };
    let wav: ReturnType<typeof decodeSpeechWav>;
    let analysis: ReturnType<typeof analyzeSpeechWav>;
    try {
      wav = decodeSpeechWav(rendered.audio);
      analysis = analyzeSpeechWav(wav, input.settings, input.referencePitchHz);
    } catch (error) {
      return {
        ok: false,
        code: "wav-unreadable",
        message: `The speech model returned audio Orvlet cannot measure: ${failureMessage(error)}`,
        guard: report,
      };
    }
    const decision = evaluateSpeechTake({ analysis, expectedSeconds, settings: input.settings });
    report.attempts.push(attemptReport({ attempt, analysis, expectedSeconds, decision }));
    report.elapsedMs = input.now() - startedAt;
    if (decision.decision === "stop") {
      report.stopped = true;
      return { ok: false, code: "speech-guard-stopped", message: `Speech stopped: ${describeGuardReason(decision.reason)}.`, guard: report };
    }
    if (decision.decision === "redraw") {
      // At most maxRedraws redraws, and no redraw starts once the wall-clock budget is spent.
      const bound = attempt > input.settings.maxRedraws ? ("max-redraws" as const) : report.elapsedMs >= input.settings.redrawBudgetMs ? ("time-budget" as const) : null;
      if (bound) {
        const last = report.attempts.at(-1);
        if (last) last.bound = bound;
      } else {
        report.redraws += 1;
        continue;
      }
    }
    return {
      ...rendered,
      seconds: rendered.seconds || wav.samples.length / wav.sampleRate,
      sampleRate: rendered.sampleRate || wav.sampleRate,
      guard: report,
    };
  }
}

/** The median pitch of the accepted take, kept for the next reply's register comparison. */
export function acceptedMedianPitch(report: SpeechOutputGuardReport | undefined): number | null {
  const last = report?.attempts.at(-1);
  return last?.medianPitchHz ?? null;
}
