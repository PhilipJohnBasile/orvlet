import type { DatabaseStartupState } from "@orvlet/shared/database-startup";
import { DatabaseStartupAdmission } from "./databaseStartupAdmission.js";
import type { RemoteWorkspaceServicePortRegistration } from "./remoteWorkspaceServicePortBridge.js";

export interface StartupRootCoordinatorCallbacks<TRootModule> {
  onMountRoot: (
    rootModule: TRootModule,
    port: MessagePort,
    pendingRemotePorts: RemoteWorkspaceServicePortRegistration[],
  ) => void;
  onRemotePortReady?: (
    rootModule: TRootModule,
    registration: RemoteWorkspaceServicePortRegistration,
  ) => void;
  onRootLoadError?: (error: Error) => void;
}

/**
 * Single state owner for renderer startup admission and lazy business-root handoff
 * (specs/standalone-desktop.md, "Startup").
 *
 * Preload can deliver `DatabaseStartupState` ("ready"), `ServicePort`, or `ScopedServicePort`
 * messages before the dynamically imported business root module resolves. This coordinator buffers
 * the admitted ready port and any early remote workspace ports synchronously so nothing is lost
 * or raced across the lazy boundary.
 */
export class StartupRootCoordinator<TRootModule> {
  private readonly admission = new DatabaseStartupAdmission();
  private readyPort: MessagePort | null = null;
  private rootModule: TRootModule | null = null;
  private rootLoadError: Error | null = null;
  private mounted = false;
  private readonly pendingRemotePorts: RemoteWorkspaceServicePortRegistration[] = [];

  constructor(private readonly callbacks: StartupRootCoordinatorCallbacks<TRootModule>) {}

  get state(): DatabaseStartupState | null {
    return this.admission.state;
  }

  get isMounted(): boolean {
    return this.mounted;
  }

  get loadError(): Error | null {
    return this.rootLoadError;
  }

  acceptState(next: DatabaseStartupState): boolean {
    if (this.mounted) return false;
    if (!this.admission.acceptState(next)) return false;
    if (this.admission.state?.phase !== "ready" && this.readyPort) {
      this.readyPort.close();
      this.readyPort = null;
    }
    this.captureReadyPortIfAvailable();
    this.tryMount();
    return true;
  }

  setFallbackStateIfEmpty(fallback: DatabaseStartupState): boolean {
    if (this.mounted || this.admission.state) return false;
    this.admission.state = fallback;
    return true;
  }

  acceptServicePort(payload: unknown, port: MessagePort): void {
    if (this.mounted) {
      port.close();
      return;
    }
    this.admission.acceptPort(payload, port);
    this.captureReadyPortIfAvailable();
    this.tryMount();
  }

  acceptRemoteWorkspacePort(registration: RemoteWorkspaceServicePortRegistration): void {
    if (this.mounted && this.rootModule && this.callbacks.onRemotePortReady) {
      this.callbacks.onRemotePortReady(this.rootModule, registration);
      return;
    }
    this.pendingRemotePorts.push(registration);
  }

  attachRootModule(rootModule: TRootModule): void {
    if (this.rootModule || this.rootLoadError) return;
    this.rootModule = rootModule;
    this.tryMount();
  }

  failRootModule(error: unknown): void {
    if (this.mounted || this.rootLoadError) return;
    this.rootLoadError = error instanceof Error ? error : new Error(String(error));
    this.callbacks.onRootLoadError?.(this.rootLoadError);
  }

  private captureReadyPortIfAvailable(): void {
    if (this.readyPort) return;
    const port = this.admission.takeReadyPort();
    if (port) this.readyPort = port;
  }

  private tryMount(): void {
    if (this.mounted || this.rootLoadError || !this.readyPort || !this.rootModule) return;
    this.mounted = true;
    const port = this.readyPort;
    this.readyPort = null;
    const remotePorts = this.pendingRemotePorts.splice(0);
    this.callbacks.onMountRoot(this.rootModule, port, remotePorts);
  }
}
