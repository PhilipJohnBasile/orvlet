// One Tree-sitter worker for every editor view of the window (specs/file-editor.md, "Syntax
// highlighting"). Each view keeps its own `docId`; this hands every view a handle that looks like
// its own worker. The worker ends 30 s after the last view closed; a worker that failed is replaced
// for views opened later.
import type { TreeSitterRequest } from "./treeSitterProtocol.js";
import type { TreeSitterWorkerLike } from "./treeSitterHighlighting.js";

const IDLE_TERMINATE_MS = 30_000;

interface SharedState {
  worker: TreeSitterWorkerLike;
  handles: Set<SharedHandle>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  failed: boolean;
}

let shared: SharedState | null = null;

class SharedHandle implements TreeSitterWorkerLike {
  readonly messageListeners = new Set<(event: MessageEvent) => void>();
  readonly errorListeners = new Set<(event: Event) => void>();
  private released = false;

  constructor(private readonly state: SharedState) {}

  postMessage(message: TreeSitterRequest): void {
    if (this.released) return;
    this.state.worker.postMessage(message);
  }

  addEventListener(type: "message" | "error", listener: ((event: MessageEvent) => void) | ((event: Event) => void)): void {
    if (type === "message") this.messageListeners.add(listener as (event: MessageEvent) => void);
    else this.errorListeners.add(listener as (event: Event) => void);
  }

  /** Releases this view's use of the worker (the view posts `close` for its document first). */
  terminate(): void {
    if (this.released) return;
    this.released = true;
    this.state.handles.delete(this);
    if (this.state.handles.size === 0 && !this.state.failed) {
      this.state.idleTimer = setTimeout(() => {
        if (shared === this.state && this.state.handles.size === 0) {
          this.state.worker.terminate();
          shared = null;
        }
      }, IDLE_TERMINATE_MS);
      // Under Node (tests) the timer must not keep the process alive; browsers have no `unref`.
      (this.state.idleTimer as { unref?: () => void }).unref?.();
    }
  }
}

/** A handle on the window's shared worker, created with `create` when there is none. */
export function acquireSharedTreeSitterWorker(create: () => TreeSitterWorkerLike): TreeSitterWorkerLike {
  if (!shared || shared.failed) {
    const worker = create();
    const state: SharedState = { worker, handles: new Set(), idleTimer: null, failed: false };
    worker.addEventListener("message", (event: MessageEvent) => {
      for (const handle of Array.from(state.handles)) for (const listener of handle.messageListeners) listener(event);
    });
    worker.addEventListener("error", (event: Event) => {
      state.failed = true;
      for (const handle of Array.from(state.handles)) for (const listener of handle.errorListeners) listener(event);
      worker.terminate();
      if (shared === state) shared = null;
    });
    shared = state;
  }
  const state = shared;
  if (state.idleTimer !== null) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
  const handle = new SharedHandle(state);
  state.handles.add(handle);
  return handle;
}

export function sharedTreeSitterWorkerHandleCount(): number {
  return shared?.handles.size ?? 0;
}
