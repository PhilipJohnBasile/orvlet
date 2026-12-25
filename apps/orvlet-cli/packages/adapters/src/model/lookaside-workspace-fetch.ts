// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { isOrvletEngineBaseUrl } from "@orvlet/shared/orvlet-engine";
import { lookasideWorkspaceAuthorityKey, type LookasideWorkspacePort } from "./lookaside-workspace-port.js";

const CANDIDATES = "orvlet_lookaside_candidates";
const PREPARATION = "orvlet_lookaside_preparation";
const MAX_ID = 0x7fff_ffff;
function tokens(value: unknown, maximum: number): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= maximum &&
    value.every((id) => Number.isSafeInteger(id) && id >= 0 && id <= MAX_ID);
}

async function bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const canceled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([canceled, operation]); }
  finally { signal.removeEventListener("abort", abort); }
}

/** Last body boundary: remove forged fields for every provider, then consult trusted owner ports. */
export function createLookasideWorkspaceFetch(input: {
  fetch: typeof fetch;
  engineEndpoint: boolean;
  baseURL: string;
  workspace?: LookasideWorkspacePort;
  preparationFetch?: typeof fetch;
}): typeof fetch {
  return async (request, init) => {
    const text = typeof init?.body === "string" ? init.body :
      init?.body == null && request instanceof Request ? await request.clone().text() : undefined;
    if (!text) return input.fetch(request, init);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return input.fetch(request, init); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return input.fetch(request, init);
    const body = { ...parsed } as Record<string, unknown>;
    const hadTransportFields = Object.hasOwn(body, CANDIDATES) || Object.hasOwn(body, PREPARATION);
    delete body[CANDIDATES];
    delete body[PREPARATION];
    const port = input.workspace;
    const url = new URL(request instanceof Request ? request.url : String(request));
    const base = new URL(input.baseURL);
    // Never consult the workspace on another endpoint, route or provider.
    if (body.orvlet_speculation !== "off" && input.engineEndpoint && isOrvletEngineBaseUrl(input.baseURL) && url.origin === base.origin &&
      url.pathname === `${base.pathname.replace(/\/$/u, "")}/chat/completions` && port) {
      try {
        const requestSignal = init?.signal ?? (request instanceof Request ? request.signal : undefined);
        const signal = AbortSignal.any([AbortSignal.timeout(5000), ...(requestSignal ? [requestSignal] : [])]);
        const current = await bounded(Promise.resolve(port.authority()), signal);
        const authority = current ? { ...current } : undefined;
        const key = lookasideWorkspaceAuthorityKey(authority);
        if (key && authority) {
          signal.throwIfAborted();
          const approved = await bounded(port.approvedText(), signal);
          if (!Array.isArray(approved) || approved.length > 8 || approved.some((text) => typeof text !== "string" || text.length > 65_536)) throw new Error("Invalid approved input");
          signal.throwIfAborted();
          const prepared = await bounded(port.prepare({ body, approvedText: approved, signal, endpoint: input.baseURL,
            headers: new Headers(init?.headers ?? (request instanceof Request ? request.headers : undefined)),
            transport: input.preparationFetch ?? input.fetch }), signal);
          if (prepared && typeof prepared.tokenizerRevision === "string" && prepared.tokenizerRevision.trim() && prepared.tokenizerRevision.length <= 256 &&
            typeof prepared.lease === "string" && prepared.lease.trim() && prepared.lease.length <= 4096 && tokens(prepared.promptTokens, 1_048_576) &&
            prepared.promptTokens.length >= 3 && Array.isArray(prepared.approvedTokens) &&
            prepared.approvedTokens.length === approved.length && prepared.approvedTokens.every((ids) => Array.isArray(ids) && (ids.length === 0 || tokens(ids, 131_072))) &&
            lookasideWorkspaceAuthorityKey(await bounded(Promise.resolve(port.authority()), signal)) === key) {
            signal.throwIfAborted();
            const blocks = await bounded(port.exchange({ workspacePath: authority.workspacePath,
              workspaceIdentity: authority.workspaceIdentity?.trim() || authority.workspacePath,
              tokenizerRevision: prepared.tokenizerRevision, approvedTokens: prepared.approvedTokens,
              promptTokens: prepared.promptTokens, consentEpoch: authority.consentEpoch, signal }), signal);
            if (Array.isArray(blocks) && blocks.length > 0 && blocks.length <= 32 &&
              blocks.every((block) => tokens(block, 19) && block.length >= 4) &&
              blocks.reduce((total, block) => total + block.length, 0) <= 512 && lookasideWorkspaceAuthorityKey(await bounded(Promise.resolve(port.authority()), signal)) === key && !init?.signal?.aborted &&
              !(request instanceof Request && request.signal.aborted)) {
              body[CANDIDATES] = blocks;
              body[PREPARATION] = prepared.lease;
            }
          }
        }
      } catch {
        // Optional drafting failures do not fail or retry the original inference request.
      }
    }
    if (!hadTransportFields && !Object.hasOwn(body, CANDIDATES)) return input.fetch(request, init);
    const patchedBody = JSON.stringify(body);
    return request instanceof Request ? input.fetch(new Request(request, { ...init, body: patchedBody })) :
      input.fetch(request, { ...init, body: patchedBody });
  };
}
