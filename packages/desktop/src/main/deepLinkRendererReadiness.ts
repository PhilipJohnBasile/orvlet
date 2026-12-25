/**
 * Tracks which main-window renderers can receive "open workspace" requests, and holds requests that arrive
 * before a renderer is ready (specs/standalone-desktop.md, "Startup").
 *
 * A renderer is ready once it reports RendererReady, which it does when its tabs have been restored; before
 * that an opened folder could be replaced by the restore. A navigation (reload) makes it not ready again.
 * Requests without a target window (cold start) go to the first renderer that becomes ready. Requests are
 * kept in order; a later request never drops an earlier one.
 */
export interface PendingOpenWorkspaceRequest {
  path: string;
  targetWebContentsId?: number;
}

export type OpenWorkspaceRouteResult = "send" | "queued";

export class DeepLinkRendererReadiness {
  private readonly ready = new Set<number>();
  private pending: PendingOpenWorkspaceRequest[] = [];

  isReady(webContentsId: number): boolean {
    return this.ready.has(webContentsId);
  }

  /** Routes a request for a known window: send now, or hold it until that renderer is ready. */
  route(path: string, targetWebContentsId: number): OpenWorkspaceRouteResult {
    if (this.ready.has(targetWebContentsId)) return "send";
    this.pending.push({ path, targetWebContentsId });
    return "queued";
  }

  /** Holds a request that has no window yet; the first renderer to become ready receives it. */
  queueWithoutWindow(path: string): void {
    this.pending.push({ path });
  }

  /** Marks a renderer ready and returns the requests it must receive now, in arrival order. */
  markReady(webContentsId: number): string[] {
    this.ready.add(webContentsId);
    const deliver: string[] = [];
    const keep: PendingOpenWorkspaceRequest[] = [];
    for (const request of this.pending) {
      if (request.targetWebContentsId == null || request.targetWebContentsId === webContentsId) {
        deliver.push(request.path);
      } else {
        keep.push(request);
      }
    }
    this.pending = keep;
    return deliver;
  }

  /** The renderer navigated or reloaded; requests wait until it reports ready again. */
  markNotReady(webContentsId: number): void {
    this.ready.delete(webContentsId);
  }

  /** The window closed: forget it; requests addressed to it go to the next renderer that becomes ready. */
  clearWindow(webContentsId: number): void {
    this.ready.delete(webContentsId);
    this.pending = this.pending.map((request) =>
      request.targetWebContentsId === webContentsId ? { path: request.path } : request,
    );
  }

  get pendingCount(): number {
    return this.pending.length;
  }
}
