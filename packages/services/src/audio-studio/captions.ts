// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Timed source and translated captions in the audio studio (specs/timed-translated-captions.md,
// "In the app", row 1492). One media file (a WAV, or a video whose audio is extracted first) is
// transcribed by this Mac's Orvlet Engine with the user's Whisper folder, translated one line at a
// time by a model the user picked from the workspace's configured models, exported as SRT/WebVTT
// plus a manifest under `<workspace>/audio-studio/captions/<id>/`, and always shown as read back
// from disk. Nothing is invented: a missing route refuses before any work.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AudioRoutesConfig, CaptionsDetail, CaptionsSummary } from "@orvlet/shared/audio-studio";
import type { ModelSelection } from "@orvlet/shared/model-selection";
import type { OrvletEngineMediaService } from "../model-provider/orvletEngineMedia.js";
import { prepareCaptionMedia, type CaptionIntakeTools } from "../captions/captionMediaIntake.js";
import { createEngineCaptionTranscriber, createModelCaptionTranslator } from "../captions/timedCaptionRoutes.js";
import { exportTimedCaptions, loadTimedCaptions } from "../captions/timedCaptionsExport.js";
import { produceTimedCaptions } from "../captions/timedCaptionsService.js";

/** The target languages a general chat-model route declares for caption translation. */
export const CAPTION_CHAT_MODEL_TARGET_LANGUAGES: readonly string[] = ["en", "es", "fr", "de", "it", "pt", "nl", "ja", "zh", "ko", "ru", "ar", "hi"];

const CAPTIONS_ID = /^cap-[a-f0-9]{8}$/u;

/** The workspace text generation the meeting summaries use (the user's chosen model). */
export type CaptionTextGenerate = (params: {
  workspacePath: string;
  workspaceIdentity?: string;
  selection: ModelSelection;
  prompt: string;
  querySource: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}) => Promise<{ text: string }>;

export interface CaptionHostContext {
  /** This Mac's Orvlet Engine (desktop Local Host only). */
  media: Pick<OrvletEngineMediaService, "transcribe" | "alignTranscript"> | undefined;
  generateText: CaptionTextGenerate | undefined;
  routes: () => Promise<{ config: AudioRoutesConfig }>;
  intakeTools?: () => Promise<CaptionIntakeTools>;
  now: () => string;
}

interface CaptionsSourceFile {
  version: 1;
  id: string;
  title: string;
  createdAt: string;
  source: CaptionsDetail["captions"]["source"];
  sourceLanguage: string;
  targetLanguage: string;
  change?: { fromCaption: number; targetLanguage: string };
  glossary: string[];
  model: string;
  supportedTargetLanguages: string[];
}

export interface ProduceCaptionsRequest {
  title: string;
  sourcePath: string;
  sourceLanguage: string;
  targetLanguage: string;
  change?: { fromCaption: number; targetLanguage: string } | undefined;
  glossary: string[];
  selection: ModelSelection;
}

async function writeAtomic(path: string, data: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  await writeFile(temporary, data, "utf8");
  await rename(temporary, path);
}

export class CaptionHost {
  constructor(private readonly ctx: CaptionHostContext) {}

  private base(root: string): string {
    return join(root, "audio-studio", "captions");
  }

  private dir(root: string, id: string): string {
    if (!CAPTIONS_ID.test(id)) throw new Error("That captions id is not valid.");
    return join(this.base(root), id);
  }

  async list(root: string): Promise<CaptionsSummary[]> {
    const entries = await readdir(this.base(root), { withFileTypes: true }).catch(() => []);
    const summaries: CaptionsSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !CAPTIONS_ID.test(entry.name)) continue;
      try {
        const detail = await this.detail(root, entry.name);
        summaries.push({
          id: detail.captions.id,
          title: detail.captions.title,
          createdAt: detail.captions.createdAt,
          state: detail.state,
          sourceLanguage: detail.captions.sourceLanguage,
          targetLanguage: detail.captions.targetLanguage,
          captions: detail.sourceTrack.length,
        });
      } catch {
        // An unfinished or damaged folder is not listed.
      }
    }
    return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async detail(root: string, id: string): Promise<CaptionsDetail> {
    const dir = this.dir(root, id);
    const raw = await readFile(join(dir, "captions-source.json"), "utf8").catch(() => {
      throw new Error(`There are no captions ${id} in this project.`);
    });
    const source = JSON.parse(raw) as CaptionsSourceFile;
    const loaded = await loadTimedCaptions(dir);
    const worst = (report: typeof loaded.sourceTiming) =>
      report.segments.reduce<number | null>((max, segment) => (segment.worstOffsetMs === null ? max : Math.max(max ?? 0, segment.worstOffsetMs)), null);
    return {
      kind: "captions-detail",
      captions: {
        id: source.id,
        title: source.title,
        createdAt: source.createdAt,
        dir,
        source: { ...source.source, durationMs: loaded.manifest.media.durationMs },
        sourceLanguage: source.sourceLanguage,
        targetLanguage: source.targetLanguage,
        ...(source.change ? { change: source.change } : {}),
        glossary: source.glossary,
        model: source.model,
        supportedTargetLanguages: source.supportedTargetLanguages,
      },
      state: loaded.manifest.state,
      sourceTrack: [...loaded.manifest.sourceTrack],
      translatedTrack: [...loaded.manifest.translatedTrack],
      issues: [...loaded.manifest.issues],
      languageRanges: [...loaded.manifest.languageRanges],
      drift: {
        sourceWorstMs: worst(loaded.sourceTiming),
        translatedWorstMs: worst(loaded.translatedTiming),
        allWithinZero: loaded.sourceTiming.allWithinTolerance && loaded.translatedTiming.allWithinTolerance,
        parseErrors: loaded.parseErrors.length,
      },
      files: {
        manifest: join(dir, "captions.json"),
        sourceSrt: join(dir, "captions.source.srt"),
        sourceVtt: join(dir, "captions.source.vtt"),
        translatedSrt: join(dir, "captions.translated.srt"),
        translatedVtt: join(dir, "captions.translated.vtt"),
      },
    };
  }

  async produce(
    root: string,
    target: { workspacePath: string; workspaceIdentity?: string },
    request: ProduceCaptionsRequest,
    signal: AbortSignal,
  ): Promise<CaptionsDetail> {
    // Every route is checked before any work, so a missing one never leaves a half-made folder.
    const media = this.ctx.media;
    if (!media) throw new Error("Captions need the Orvlet Engine, which runs only in the Orvlet desktop app on this Mac.");
    const generateText = this.ctx.generateText;
    if (!generateText) throw new Error("Captions need a model to translate with, which this Host cannot reach.");
    const whisper = (await this.ctx.routes()).config.models.whisper?.trim();
    if (!whisper) throw new Error("Choose a Whisper folder in Local routes first; captions are transcribed with it.");
    const intake = await prepareCaptionMedia(request.sourcePath, {
      ...(this.ctx.intakeTools ? { tools: await this.ctx.intakeTools() } : {}),
      signal,
    });
    const transcribe = createEngineCaptionTranscriber({ media, whisperModelPath: whisper, fileName: "media.wav" });
    const translate = createModelCaptionTranslator({
      glossary: request.glossary,
      complete: async ({ system, user, signal: callSignal }) => {
        const result = await generateText({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          selection: request.selection,
          prompt: `${system}\n\nSubtitle line:\n${user}`,
          querySource: "timed-captions",
          maxOutputTokens: 256,
          ...(callSignal ? { signal: callSignal } : {}),
        });
        return result.text;
      },
    });
    const result = await produceTimedCaptions({
      media: { fileName: intake.fileName, wav: intake.wav },
      sourceLanguage: request.sourceLanguage,
      targetLanguage: request.targetLanguage,
      supportedTargetLanguages: CAPTION_CHAT_MODEL_TARGET_LANGUAGES,
      transcribe,
      translate,
      // The change applies from the n-th caption once the captions exist; past the end it changes nothing.
      ...(request.change
        ? {
            resolveTargetLanguageChanges: (segments) => {
              const at = request.change ? segments[request.change.fromCaption - 1]?.id : undefined;
              return at && request.change ? [{ atSegmentId: at, targetLanguage: request.change.targetLanguage }] : [];
            },
          }
        : {}),
      glossary: request.glossary,
      signal,
    });
    if (signal.aborted) throw new DOMException("Caption production cancelled.", "AbortError");
    const id = `cap-${randomUUID().replace(/-/gu, "").slice(0, 8)}`;
    const dir = this.dir(root, id);
    await mkdir(dir, { recursive: true });
    try {
      await exportTimedCaptions(dir, result);
      const source: CaptionsSourceFile = {
        version: 1,
        id,
        title: request.title,
        createdAt: this.ctx.now(),
        source: { ...intake.original, intake: intake.intake, durationMs: result.media.durationMs },
        sourceLanguage: request.sourceLanguage,
        targetLanguage: request.targetLanguage,
        ...(request.change ? { change: request.change } : {}),
        glossary: request.glossary,
        model: `${request.selection.providerId}/${request.selection.modelId}`,
        supportedTargetLanguages: [...CAPTION_CHAT_MODEL_TARGET_LANGUAGES],
      };
      // Written last: a folder without it is not listed.
      await writeAtomic(join(dir, "captions-source.json"), `${JSON.stringify(source, null, 2)}\n`);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    return this.detail(root, id);
  }
}
