import type { LanguageModelMiddleware } from "ai";
import {
  DEFAULT_THINK_CLOSE_ONLY_HOLD_MS,
  DEFAULT_THINK_CLOSE_ONLY_IDLE_RELEASE_MS,
  DEFAULT_THINK_CLOSE_ONLY_LOOKAHEAD_CHARS,
  ThinkTagSplitter,
  type ThinkSegment,
} from "./think-tag-splitter.js";

export {
  DEFAULT_THINK_CLOSE_ONLY_HOLD_MS,
  DEFAULT_THINK_CLOSE_ONLY_IDLE_RELEASE_MS,
  DEFAULT_THINK_CLOSE_ONLY_LOOKAHEAD_CHARS,
  ThinkTagSplitter,
} from "./think-tag-splitter.js";

export interface ThinkTagReasoningOptions {
  /**
   * Explicit close-only template mode: the prompt template already opened `<think>`, so the first
   * text part starts directly in reasoning mode and routes chunks to `reasoning_delta` until
   * `</think>` / `</thinking>` arrives (no 256-char or 1.5s holdback drop-out). Ignored once the
   * provider emits native `reasoning-*` parts.
   */
  assumeInitialReasoning?: boolean;
  /** Enables close-only lookahead detection on the start of text parts; defaults to `true`. */
  detectCloseOnly?: boolean;
  /** Strips an orphan leading `</think>` / `</thinking>` when `detectCloseOnly` is false. */
  stripLeadingOrphanCloseTag?: boolean;
  closeOnlyLookaheadChars?: number;
  /** Quiet time (ms) after which held, undecided text is released as text; 0 turns it off. */
  closeOnlyIdleReleaseMs?: number;
  /**
   * Total time (ms) after which held, undecided text is released as text even though more chunks
   * keep arriving (a slow local model may never pause for the idle bound); 0 turns it off.
   */
  closeOnlyHoldMs?: number;
}

type WrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>;
type DoStreamResult = Awaited<ReturnType<Parameters<WrapStream>[0]["doStream"]>>;
type StreamPart = DoStreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;
type WrapGenerate = NonNullable<LanguageModelMiddleware["wrapGenerate"]>;
type DoGenerateResult = Awaited<ReturnType<Parameters<WrapGenerate>[0]["doGenerate"]>>;
type ContentPart = DoGenerateResult["content"][number];

/** Parts that must not overtake text still held back by a splitter. */
const FLUSH_BEFORE_PART_TYPES = new Set([
  "tool-input-start",
  "tool-input-delta",
  "tool-input-end",
  "tool-call",
  "tool-result",
  "file",
  "source",
  "finish",
  "error",
]);

export function thinkTagReasoningMiddleware(
  options: ThinkTagReasoningOptions = {},
): LanguageModelMiddleware {
  const assumeInitialReasoning = options.assumeInitialReasoning === true;
  const detectCloseOnlyEnabled = options.detectCloseOnly !== false;
  const stripLeadingOrphanCloseTag = options.stripLeadingOrphanCloseTag === true;
  const lookahead = options.closeOnlyLookaheadChars ?? DEFAULT_THINK_CLOSE_ONLY_LOOKAHEAD_CHARS;
  const generateLookahead = options.closeOnlyLookaheadChars ?? Number.POSITIVE_INFINITY;
  const idleReleaseMs = options.closeOnlyIdleReleaseMs ?? DEFAULT_THINK_CLOSE_ONLY_IDLE_RELEASE_MS;
  const holdMs = options.closeOnlyHoldMs ?? DEFAULT_THINK_CLOSE_ONLY_HOLD_MS;

  return {
    specificationVersion: "v3",
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate();
      const providerReasoning = result.content.some((part) => part.type === "reasoning");
      let initialReasoningPending = assumeInitialReasoning && !providerReasoning;
      const content: ContentPart[] = [];
      for (const part of result.content) {
        if (part.type !== "text") {
          content.push(part);
          continue;
        }
        const useInitialReasoning = initialReasoningPending;
        initialReasoningPending = false;
        const splitter = new ThinkTagSplitter(
          detectCloseOnlyEnabled && !providerReasoning,
          generateLookahead,
          {
            assumeInitialReasoning: useInitialReasoning,
            stripLeadingOrphanCloseTag: stripLeadingOrphanCloseTag && !providerReasoning,
          },
        );
        const segments = [...splitter.push(part.text), ...splitter.flush()];
        let reasoning = "";
        let text = "";
        for (const segment of segments) {
          if (segment.kind === "reasoning") reasoning += segment.text;
          else text += segment.text;
        }
        if (reasoning.length === 0 && text === part.text) {
          content.push(part);
          continue;
        }
        if (reasoning.length > 0) content.push({ type: "reasoning", text: reasoning });
        if (text.length > 0 || reasoning.length === 0) content.push({ ...part, text });
      }
      return { ...result, content };
    },
    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream();
      let providerReasoning = false;
      let initialReasoningPending = assumeInitialReasoning;
      let reasoningCounter = 0;
      const parts = new Map<
        string,
        { splitter: ThinkTagSplitter; textStart?: StreamPart; textStarted: boolean; reasoningId?: string }
      >();
      const createStreamSplitter = (): ThinkTagSplitter => {
        const useInitialReasoning = initialReasoningPending && !providerReasoning;
        initialReasoningPending = false;
        return new ThinkTagSplitter(detectCloseOnlyEnabled && !providerReasoning, lookahead, {
          assumeInitialReasoning: useInitialReasoning,
          stripLeadingOrphanCloseTag: stripLeadingOrphanCloseTag && !providerReasoning,
        });
      };

      const publish = (
        id: string,
        segments: ThinkSegment[],
        controller: TransformStreamDefaultController<StreamPart>,
      ) => {
        const state = parts.get(id);
        if (!state) return;
        for (const segment of segments) {
          if (segment.kind === "text") {
            if (!state.textStarted && state.textStart) {
              controller.enqueue(state.textStart);
              state.textStarted = true;
            }
            controller.enqueue({ type: "text-delta", id, delta: segment.text } as StreamPart);
            continue;
          }
          if (!state.reasoningId) {
            state.reasoningId = `think-tag-${reasoningCounter++}`;
            controller.enqueue({ type: "reasoning-start", id: state.reasoningId } as StreamPart);
          }
          if (segment.text.length > 0) {
            controller.enqueue({
              type: "reasoning-delta",
              id: state.reasoningId,
              delta: segment.text,
            } as StreamPart);
          }
          if (segment.closed) {
            controller.enqueue({ type: "reasoning-end", id: state.reasoningId } as StreamPart);
            state.reasoningId = undefined;
          }
        }
      };

      const flushAll = (controller: TransformStreamDefaultController<StreamPart>) => {
        clearIdleRelease();
        clearHold();
        for (const [id, state] of parts) publish(id, state.splitter.flush(), controller);
      };

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let holdTimer: ReturnType<typeof setTimeout> | undefined;
      let closed = false;
      const clearIdleRelease = () => {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = undefined;
      };
      const clearHold = () => {
        if (holdTimer !== undefined) clearTimeout(holdTimer);
        holdTimer = undefined;
      };
      const hasUndecided = () => [...parts.values()].some((state) => state.splitter.isUndecided);
      const releaseUndecided = (controller: TransformStreamDefaultController<StreamPart>) => {
        if (closed) return;
        try {
          for (const [id, state] of parts) {
            if (state.splitter.isUndecided) publish(id, state.splitter.resolveAsText(true), controller);
          }
        } catch {
          // The consumer already ended the stream; nothing is waiting for the text.
        }
      };
      const armIdleRelease = (controller: TransformStreamDefaultController<StreamPart>) => {
        clearIdleRelease();
        if (idleReleaseMs <= 0 || closed || !hasUndecided()) return;
        idleTimer = setTimeout(() => {
          idleTimer = undefined;
          releaseUndecided(controller);
        }, idleReleaseMs);
        idleTimer.unref?.();
      };
      const armHold = (controller: TransformStreamDefaultController<StreamPart>) => {
        if (!hasUndecided()) {
          clearHold();
          return;
        }
        if (holdMs <= 0 || closed || holdTimer !== undefined) return;
        holdTimer = setTimeout(() => {
          holdTimer = undefined;
          releaseUndecided(controller);
        }, holdMs);
        holdTimer.unref?.();
      };

      return {
        stream: stream.pipeThrough(
          new TransformStream<StreamPart, StreamPart>({
            transform(chunk, controller) {
              clearIdleRelease();
              transformPart(chunk, controller);
              armIdleRelease(controller);
              armHold(controller);
            },
            flush(controller) {
              closed = true;
              flushAll(controller);
              for (const [id, state] of parts) {
                if (state.textStarted) controller.enqueue({ type: "text-end", id } as StreamPart);
              }
              parts.clear();
            },
          }),
        ),
        ...rest,
      };

      function transformPart(chunk: StreamPart, controller: TransformStreamDefaultController<StreamPart>): void {
        switch (chunk.type) {
          case "text-start":
            parts.set(chunk.id, {
              splitter: createStreamSplitter(),
              textStart: chunk,
              textStarted: false,
            });
            return;
          case "text-delta": {
            if (!parts.has(chunk.id)) {
              parts.set(chunk.id, {
                splitter: createStreamSplitter(),
                textStarted: true,
              });
            }
            publish(chunk.id, parts.get(chunk.id)!.splitter.push(chunk.delta), controller);
            return;
          }
          case "text-end": {
            const state = parts.get(chunk.id);
            if (!state) {
              controller.enqueue(chunk);
              return;
            }
            publish(chunk.id, state.splitter.flush(), controller);
            if (state.textStarted) controller.enqueue(chunk);
            parts.delete(chunk.id);
            return;
          }
          case "reasoning-start":
          case "reasoning-delta":
            if (!providerReasoning) {
              providerReasoning = true;
              initialReasoningPending = false;
              for (const [id, state] of parts) {
                publish(id, state.splitter.resolveAsText(false), controller);
              }
            }
            controller.enqueue(chunk);
            return;
          default:
            if (FLUSH_BEFORE_PART_TYPES.has(chunk.type)) flushAll(controller);
            controller.enqueue(chunk);
        }
      }
    },
  };
}
