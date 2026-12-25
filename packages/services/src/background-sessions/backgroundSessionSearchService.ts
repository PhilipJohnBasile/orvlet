// Host implementation of background-session meaning search and local summary (row 2776). It reads
// each child session through the same read-only agent service the subagent pane uses, embeds only
// on this Mac through the Knowledge encoder, and never sends transcript text to a remote endpoint.
import {
  BACKGROUND_SESSION_SUMMARY_MAX_CHARS,
  summarizeBackgroundSession,
  textFromOrvletMessageParts,
} from "@orvlet/shared";
import type { IOrvletAgentService } from "../orvlet-agent/orvletAgent.js";
import type { OrvletEmbedTextsPurpose, OrvletEmbedTextsResponse } from "@orvlet/shared";
import type {
  BackgroundSessionRef,
  BackgroundSessionSearchRequest,
  BackgroundSessionSearchResult,
  BackgroundSessionSummaryResult,
  IBackgroundSessionSearchService,
} from "./backgroundSessionSearch.js";

const SESSION_TEXT_MAX = 8_000;
const TRANSCRIPT_MESSAGES_MAX = 40;
const SESSIONS_MAX = 40;
const SEMANTIC_THRESHOLD = 0.35;
const EMBED_BATCH = 31;

/** The Host's local Knowledge encoder (the same port memory recall uses). */
export type BackgroundSessionEmbed = (request: {
  texts: readonly string[];
  purpose?: OrvletEmbedTextsPurpose;
  signal?: AbortSignal;
}) => Promise<OrvletEmbedTextsResponse>;

export interface CreateBackgroundSessionSearchOptions {
  agent: Pick<IOrvletAgentService, "readSessionMessages">;
  embed: BackgroundSessionEmbed;
  logger?: { warn(message: string, details?: unknown): void };
}

export function createBackgroundSessionSearchService(
  options: CreateBackgroundSessionSearchOptions,
): IBackgroundSessionSearchService {
  const log = options.logger ?? { warn: () => undefined };

  async function transcriptText(
    workspace: { workspacePath: string; workspaceIdentity?: string },
    sessionId: string,
    title: string | undefined,
  ): Promise<{ text: string; messages: BackgroundSessionSummaryResult["messages"]; summary: string }> {
    const messages = await options.agent.readSessionMessages({
      workspacePath: workspace.workspacePath,
      ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
      sessionId,
    });
    const lines: string[] = [];
    for (const message of messages.slice(-TRANSCRIPT_MESSAGES_MAX)) {
      const text = textFromOrvletMessageParts(message.parts).replace(/\s+/gu, " ").trim();
      if (!text) continue;
      lines.push(`${message.info.role === "user" ? "User" : "Agent"}: ${text}`);
    }
    const summary = summarizeBackgroundSession(
      messages.flatMap((message) => {
        const text = textFromOrvletMessageParts(message.parts).trim();
        if (!text || (message.info.role !== "user" && message.info.role !== "assistant")) return [];
        return [{ role: message.info.role, text }];
      }),
    );
    const text = `${title ? `${title}\n` : ""}${lines.join("\n")}`.slice(0, SESSION_TEXT_MAX);
    return { text, messages: messages.length, summary };
  }

  async function embedMany(texts: readonly string[], purpose: "query" | "document"): Promise<OrvletEmbedTextsResponse> {
    return options.embed({ texts, purpose });
  }

  async function search(request: BackgroundSessionSearchRequest): Promise<BackgroundSessionSearchResult> {
    const query = request.query.trim();
    if (!query) return { available: false, reason: "noSessions", matches: [] };
    const sessions = request.sessions.filter((session) => session.sessionId.trim()).slice(0, SESSIONS_MAX);
    if (sessions.length === 0) return { available: false, reason: "noSessions", matches: [] };
    const workspace = {
      workspacePath: request.workspacePath,
      ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
    };
    const documents: Array<{ session: BackgroundSessionRef; text: string; summary: string }> = [];
    for (const session of sessions) {
      try {
        const transcript = await transcriptText(workspace, session.sessionId, session.title);
        if (transcript.text) documents.push({ session, text: transcript.text, summary: transcript.summary });
      } catch (error) {
        log.warn("background session transcript could not be read", {
          sessionId: session.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (documents.length === 1 && documents[0]?.text) {
      // Nothing to rank against; still say the encoder is available.
      const probe = await embedMany([query, documents[0].text], "query");
      if (!probe.ok) return { available: false, reason: probe.reason, errorMessage: probe.errorMessage, matches: [] };
      return {
        available: true,
        identity: probe.identity,
        matches: [{ sessionId: documents[0]!.session.sessionId, score: 1, snippet: documents[0]!.summary }],
      };
    }
    const probe = await embedMany([query], "query");
    if (!probe.ok) return { available: false, reason: probe.reason, errorMessage: probe.errorMessage, matches: [] };
    const identity = probe.identity;
    const queryVector = probe.vectors[0];
    if (!queryVector) return { available: false, reason: "failed", errorMessage: "The encoder returned no query vector.", matches: [] };
    const scored: Array<{ session: BackgroundSessionRef; score: number; summary: string }> = [];
    for (let start = 0; start < documents.length; start += EMBED_BATCH) {
      const batch = documents.slice(start, start + EMBED_BATCH);
      const embedded = await embedMany(batch.map((document) => document.text), "document");
      if (!embedded.ok) return { available: false, reason: embedded.reason, errorMessage: embedded.errorMessage, matches: [] };
      if (embedded.identity !== identity) {
        return { available: false, reason: "failed", errorMessage: "The encoder changed during the search.", matches: [] };
      }
      batch.forEach((document, index) => {
        const vector = embedded.vectors[index];
        if (!vector) return;
        scored.push({ session: document.session, score: cosine(queryVector, vector), summary: document.summary });
      });
    }
    const matches = scored
      .filter((entry) => entry.score >= SEMANTIC_THRESHOLD)
      .sort((left, right) => right.score - left.score)
      .slice(0, Math.min(request.limit ?? 20, 50))
      .map((entry) => ({ sessionId: entry.session.sessionId, score: entry.score, snippet: entry.summary }));
    return { available: true, identity, matches };
  }

  async function summarize(request: {
    workspacePath: string;
    workspaceIdentity?: string;
    sessionId: string;
  }): Promise<BackgroundSessionSummaryResult> {
    const transcript = await transcriptText(
      {
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
      },
      request.sessionId,
      undefined,
    );
    return {
      summary: transcript.summary.slice(0, BACKGROUND_SESSION_SUMMARY_MAX_CHARS),
      messages: transcript.messages,
    };
  }

  return { search, summarize };
}

function cosine(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index]! * right[index]!;
    leftNorm += left[index]! * left[index]!;
    rightNorm += right[index]! * right[index]!;
  }
  return leftNorm === 0 || rightNorm === 0 ? 0 : dot / Math.sqrt(leftNorm * rightNorm);
}
