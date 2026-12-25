import { createConnection, createServer, type Socket, type Server } from "node:net";
import { chmod, lstat, realpath, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  SELECTED_TEXT_AI_SELECTION_MAX_BYTES,
  selectedTextAiActionRequestSchema,
  selectedTextAiActionsSchema,
  validateSelectedTextAiActionResult,
  type SelectedTextAiActionRequest,
} from "@orvlet/shared/selected-text-ai-actions";

const REQUEST_PREFIX = "ORVLET_SELECTION_AI_V1";
const RESPONSE_PREFIX = "ORVLET_SELECTION_AI_OK";
/** The request reached the review dialog and ended without a replacement. */
const NO_REPLACEMENT_RESPONSE = "ORVLET_SELECTION_AI_NONE\n";
/** Orvlet refused the request before any dialog showed it. */
const REFUSED_RESPONSE = "ORVLET_SELECTION_AI_ERROR\n";
const MAX_PENDING_REQUESTS = 4;
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;

/**
 * How a dispatched request ended: the reviewed text to return, `none` when the review dialog showed
 * it and it ended without a replacement, or `refused` when no dialog ever showed it.
 */
export type SelectedTextAiDispatchOutcome =
  | { kind: "result"; text: string }
  | { kind: "none" }
  | { kind: "refused" };

export interface SelectedTextAiActionBroker {
  start(): Promise<void>;
  dispose(): Promise<void>;
}

export interface SelectedTextAiActionBrokerOptions {
  socketPath: string;
  enabled(): boolean;
  actions(): unknown;
  dispatch(request: SelectedTextAiActionRequest, signal: AbortSignal): Promise<SelectedTextAiDispatchOutcome>;
  uid: number;
  requestTimeoutMs?: number;
  logger: {
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
  };
}

/** Main's private Unix socket bridge. The renderer/runtime still own inference; this owns only a bounded reply. */
export function createSelectedTextAiActionBroker(
  options: SelectedTextAiActionBrokerOptions,
): SelectedTextAiActionBroker {
  const socketPath = resolve(options.socketPath);
  const active = new Set<AbortController>();
  let server: Server | null = null;
  let disposed = false;

  const handleConnection = (socket: Socket): void => {
    if (active.size >= MAX_PENDING_REQUESTS || disposed) {
      socket.end(REFUSED_RESPONSE);
      return;
    }
    const controller = new AbortController();
    active.add(controller);
    let input = Buffer.alloc(0);
    let handled = false;
    let completed = false;
    // Main's dispatch stays pending only while a review dialog shows the request.
    let dispatching = false;
    let timedOut = false;
    const abortHandler = () => finish(timedOut && dispatching ? NO_REPLACEMENT_RESPONSE : REFUSED_RESPONSE);
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("Selected-text action timed out."));
    }, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    timeout.unref?.();

    const finish = (response: string): void => {
      if (completed) return;
      completed = true;
      clearTimeout(timeout);
      controller.signal.removeEventListener("abort", abortHandler);
      active.delete(controller);
      if (!socket.destroyed) socket.end(response);
    };
    const fail = (): void => finish(REFUSED_RESPONSE);
    controller.signal.addEventListener("abort", abortHandler, { once: true });

    // The client finished writing (half-close): a request line must be complete by now.
    socket.on("end", () => {
      if (handled) return;
      handled = true;
      fail();
    });
    socket.on("close", () => {
      if (!completed) controller.abort(new Error("Selected-text Service client disconnected."));
      clearTimeout(timeout);
      active.delete(controller);
    });
    socket.on("error", () => {
      if (!completed) controller.abort(new Error("Selected-text Service socket failed."));
      clearTimeout(timeout);
      active.delete(controller);
    });
    socket.on("data", (chunk: Buffer) => {
      if (handled) return;
      input = Buffer.concat([input, chunk]);
      const newline = input.indexOf(0x0a);
      const maxFrameBytes = Math.ceil(SELECTED_TEXT_AI_SELECTION_MAX_BYTES * 4 / 3) + 256;
      if (input.byteLength > maxFrameBytes || (newline < 0 && input.byteLength === maxFrameBytes)) {
        handled = true;
        fail();
        return;
      }
      if (newline < 0) return;
      handled = true;
      if (input.subarray(newline + 1).some((byte) => byte !== 0x0a && byte !== 0x0d)) {
        fail();
        return;
      }
      void processFrame(input.subarray(0, newline).toString("utf8"), controller.signal).then(
        (outcome) =>
          finish(
            outcome.kind === "result"
              ? `${RESPONSE_PREFIX} ${Buffer.from(outcome.text, "utf8").toString("base64")}\n`
              : outcome.kind === "none"
                ? NO_REPLACEMENT_RESPONSE
                : REFUSED_RESPONSE,
          ),
        () => fail(),
      );
    });

    async function processFrame(frame: string, signal: AbortSignal): Promise<SelectedTextAiDispatchOutcome> {
      const parts = frame.split(" ");
      if (parts.length !== 4 || parts[0] !== REQUEST_PREFIX) throw new Error("Invalid service request frame.");
      const [, requestId, actionId, selectionBase64] = parts;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(requestId!) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(actionId!)) {
        throw new Error("Invalid service request identity.");
      }
      const selectionBytes = Buffer.from(selectionBase64!, "base64");
      if (selectionBytes.toString("base64") !== selectionBase64 || selectionBytes.byteLength > SELECTED_TEXT_AI_SELECTION_MAX_BYTES) {
        throw new Error("Invalid or oversized selected text.");
      }
      const selectedText = new TextDecoder("utf-8", { fatal: true }).decode(selectionBytes);
      const parsedActions = selectedTextAiActionsSchema.safeParse(options.actions());
      if (!options.enabled() || !parsedActions.success) throw new Error("Selected-text actions are disabled.");
      const action = parsedActions.data.find((candidate) => candidate.id === actionId);
      if (!action) throw new Error("The selected-text action no longer exists.");
      const request = selectedTextAiActionRequestSchema.parse({
        requestId,
        action,
        selectedText,
      });
      if (signal.aborted) throw signal.reason;
      dispatching = true;
      const outcome = await options.dispatch(request, signal);
      if (signal.aborted) throw signal.reason;
      return outcome.kind === "result" ? { kind: "result", text: validateSelectedTextAiActionResult(outcome.text) } : outcome;
    }
  };

  return {
    async start() {
      if (disposed || server) return;
      const directory = await realpath(dirname(socketPath));
      const directoryInfo = await lstat(directory);
      if (!directoryInfo.isDirectory() || directoryInfo.uid !== options.uid || (directoryInfo.mode & 0o077) !== 0) {
        throw new Error("The selected-text Service socket directory is not private to this user.");
      }
      const existing = await lstat(socketPath).catch(() => null);
      if (existing) {
        if (!existing.isSocket() || existing.uid !== options.uid) {
          throw new Error("The selected-text Service socket path is owned by another file.");
        }
        const available = await probeSocket(socketPath);
        if (available) throw new Error("Another Orvlet process owns the selected-text Service socket.");
        await unlink(socketPath);
      }
      // The Service client (`/usr/bin/nc -U`) shuts down its write side as soon as it has sent the
      // request line and then waits for the reply. Without half-open sockets Node closes the
      // connection at that point and every request was cancelled before anyone could answer it.
      const next = createServer({ allowHalfOpen: true }, handleConnection);
      await new Promise<void>((resolveListen, reject) => {
        next.once("error", reject);
        next.listen(socketPath, () => {
          next.off("error", reject);
          resolveListen();
        });
      });
      server = next;
      await chmod(socketPath, 0o600);
      options.logger.info("[selected-text-ai] private Service broker started");
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      for (const controller of active) controller.abort(new Error("Selected-text Service broker stopped."));
      active.clear();
      const current = server;
      server = null;
      if (current) await new Promise<void>((resolveClose) => current.close(() => resolveClose()));
      const info = await lstat(socketPath).catch(() => null);
      if (info?.isSocket() && info.uid === options.uid) await unlink(socketPath).catch(() => undefined);
    },
  };
}

async function probeSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      resolveProbe(true);
    }, 100);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolveProbe(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
    });
  });
}
