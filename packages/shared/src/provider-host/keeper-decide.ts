// The keeper-local `decide` control method (specs/persistent-provider-hosts.md, "Decision models from the command
// line"): one `POST /v1/systemone` to the keeper's own engine on loopback, with the engine token, which never leaves
// the keeper. Only a fixed shape is accepted (one state, 1-8 named questions of type choice, noul or score), so a
// control connection is not a general HTTP proxy. The engine's answer is returned as it is.
import { request as httpRequest } from "node:http";

export const KEEPER_DECIDE_METHOD = "decide";
const MAX_STATE_BYTES = 48 * 1024;
const MAX_QUESTIONS = 8;
const NAME = /^[A-Za-z0-9_-]{1,40}$/u;

export type DecideQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string | null> }
  | { type: "noul"; instructions: string; criteria?: { false?: string; true?: string } }
  | { type: "score"; instructions: string; criteria: string[] };

export interface KeeperDecideParams {
  model: string;
  state: string;
  questions: Record<string, DecideQuestion>;
  scoring?: "batched_candidate_logits";
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;

/** Validates the control request's params; anything outside the fixed shape is refused. Pure. */
export function parseKeeperDecideParams(params: unknown): { ok: true; value: KeeperDecideParams } | { ok: false; message: string } {
  if (!isRecord(params)) return { ok: false, message: "decide needs a model, a state and questions." };
  for (const key of Object.keys(params)) if (!["model", "state", "questions", "scoring"].includes(key)) return { ok: false, message: `decide does not accept the field '${key}'.` };
  if (!text(params.model, 2048)) return { ok: false, message: "decide needs a model." };
  if (!text(params.state, MAX_STATE_BYTES) || Buffer.byteLength(params.state, "utf8") > MAX_STATE_BYTES) return { ok: false, message: "decide needs a state of text up to 48 KiB." };
  if (params.scoring !== undefined && params.scoring !== "batched_candidate_logits") return { ok: false, message: "scoring is batched_candidate_logits or absent." };
  if (!isRecord(params.questions)) return { ok: false, message: "decide needs questions." };
  const names = Object.keys(params.questions);
  if (names.length < 1 || names.length > MAX_QUESTIONS) return { ok: false, message: `decide needs 1 to ${MAX_QUESTIONS} questions.` };
  const questions: Record<string, DecideQuestion> = {};
  for (const name of names) {
    const raw = (params.questions as Record<string, unknown>)[name];
    if (!NAME.test(name) || !isRecord(raw)) return { ok: false, message: `Question '${name}' is not valid.` };
    if (!text(raw.instructions, 4096)) return { ok: false, message: `Question '${name}' needs instructions.` };
    const keys = Object.keys(raw);
    if (raw.type === "choice") {
      if (keys.some((key) => !["type", "instructions", "criteria"].includes(key)) || !isRecord(raw.criteria)) return { ok: false, message: `Question '${name}' needs criteria (label to description).` };
      const labels = Object.keys(raw.criteria);
      if (labels.length < 2 || labels.length > 26 || labels.some((label) => !text(label, 80)) || Object.values(raw.criteria).some((d) => d !== null && !text(d, 400))) return { ok: false, message: `Question '${name}' needs 2 to 26 labels.` };
      questions[name] = { type: "choice", instructions: raw.instructions, criteria: raw.criteria as Record<string, string | null> };
    } else if (raw.type === "noul") {
      if (keys.some((key) => !["type", "instructions", "criteria"].includes(key))) return { ok: false, message: `Question '${name}' has an unknown field.` };
      questions[name] = { type: "noul", instructions: raw.instructions, ...(isRecord(raw.criteria) ? { criteria: raw.criteria as { false?: string; true?: string } } : {}) };
    } else if (raw.type === "score") {
      if (keys.some((key) => !["type", "instructions", "criteria"].includes(key)) || !Array.isArray(raw.criteria) || raw.criteria.length < 2 || raw.criteria.length > 26 || raw.criteria.some((d) => !text(d, 400))) return { ok: false, message: `Question '${name}' needs 2 to 26 ordered levels.` };
      questions[name] = { type: "score", instructions: raw.instructions, criteria: raw.criteria as string[] };
    } else return { ok: false, message: `Question '${name}' type is choice, noul or score.` };
  }
  return { ok: true, value: { model: params.model, state: params.state, questions, ...(params.scoring ? { scoring: params.scoring } : {}) } };
}

export class KeeperDecideError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "KeeperDecideError";
  }
}

/** One `/v1/systemone` call to the engine on 127.0.0.1:`port`; the reply (at most 256 KiB) is returned parsed. */
export function runKeeperDecide(options: { port: number; token: string; params: KeeperDecideParams; signal: AbortSignal }): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: options.params.model, state: options.params.state, questions: options.params.questions, ...(options.params.scoring ? { scoring: options.params.scoring } : {}) });
    const request = httpRequest(
      { host: "127.0.0.1", port: options.port, path: "/v1/systemone", method: "POST", headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) }, signal: options.signal },
      (response) => {
        response.setEncoding("utf8");
        let received = "";
        response.on("data", (chunk: string) => { if (received.length < 256 * 1024) received += chunk; });
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          let parsed: unknown;
          try { parsed = JSON.parse(received); } catch { /* handled below */ }
          if (status !== 200) {
            const message = isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string" ? parsed.error.message : `The engine answered HTTP ${status}.`;
            reject(new KeeperDecideError(message, `http_${status}`));
          } else if (!isRecord(parsed) || !isRecord(parsed.answers)) reject(new KeeperDecideError("The engine returned an invalid decision.", "invalid_response"));
          else resolve(parsed);
        });
        response.on("error", (error) => reject(new KeeperDecideError(error.message, "stream")));
      },
    );
    request.on("error", (error) => reject(options.signal.aborted ? new KeeperDecideError("The decision was cancelled.", "cancelled") : new KeeperDecideError(error.message, "unreachable")));
    request.end(body);
  });
}

interface DecideSocket { readonly destroyed: boolean; write(line: string): unknown }

/** Relays `decide` requests of control connections to the engine; a connection that goes away cancels its decisions. */
export function createKeeperDecideRelay(options: { port: number; token: string; isRunning: () => boolean; onActivity: () => void }) {
  const aborts = new Map<DecideSocket, Set<AbortController>>();
  return {
    relay(socket: DecideSocket, id: string, params: unknown): void {
      const write = (message: Record<string, unknown>) => { if (!socket.destroyed) socket.write(`${JSON.stringify({ ...message, id })}\n`); };
      const parsed = parseKeeperDecideParams(params);
      if (!parsed.ok) return void write({ type: "response", ok: false, error: { code: "invalid_input", message: parsed.message } });
      if (!options.isRunning()) return void write({ type: "response", ok: false, error: { code: "closed", message: "The engine has ended." } });
      options.onActivity();
      const abort = new AbortController();
      const set = aborts.get(socket) ?? new Set<AbortController>();
      set.add(abort);
      aborts.set(socket, set);
      void runKeeperDecide({ port: options.port, token: options.token, params: parsed.value, signal: abort.signal })
        .then((result) => write({ type: "response", ok: true, result }))
        .catch((error: unknown) => write({ type: "response", ok: false, error: { code: error instanceof KeeperDecideError ? error.code : "failed", message: error instanceof Error ? error.message : String(error) } }))
        .finally(() => { set.delete(abort); options.onActivity(); });
    },
    cancel(socket: DecideSocket): void {
      for (const abort of aborts.get(socket) ?? []) abort.abort();
      aborts.delete(socket);
    },
  };
}
