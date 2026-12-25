import type { Root as ReactDomRoot } from "react-dom/client";
import {
  AppErrorBoundary,
  OrvletIntlProvider,
  Root,
  createRemoteWorkspaceDisconnectedError,
  markStartupPhase,
  playTaskNotificationSound,
  registerBaseWorkspaceServices,
  registerRemoteWorkspaceSession,
} from "@orvlet/ui";
import { connectViaMessagePort, createMessagePortServiceConnection } from "@orvlet/client";
import { DesktopCommandIds } from "@orvlet/shared";
import { parseDesktopWindowRole } from "@orvlet/shared/desktopWindows";
import type { IServiceAccessor } from "@orvlet/services";
import { createDesktopPlatform } from "./desktopPlatform.js";
import { createTaskWindowPlatform } from "./taskWindowPlatform.js";
import { buildRemoteWorkspaceSessionServices } from "./remoteWorkspaceSessionServices.js";
import {
  notifyRemoteWorkspaceServicePortReady,
  type RemoteWorkspaceServicePortRegistration,
} from "./remoteWorkspaceServicePortBridge.js";

export interface MountDesktopBusinessRootOptions {
  appRoot: ReactDomRoot;
  port: MessagePort;
  pendingRemotePorts: RemoteWorkspaceServicePortRegistration[];
  isMacDesktop: boolean;
  isLocalDevelopmentRuntime: boolean;
  windowRoleRaw?: string;
  restoreSession: boolean;
  supportsSettings: boolean;
  initialWorkspaceAbsPath?: string;
  initialWorkspacePurpose?: string;
  unavailableWorkspacePath?: string;
  initialTaskId?: string;
}

let baseServicesForRemoteSessions: IServiceAccessor | null = null;

export function registerRemoteWorkspaceServicePort(
  params: RemoteWorkspaceServicePortRegistration,
): void {
  if (!baseServicesForRemoteSessions) {
    return;
  }

  const remoteConnection = createMessagePortServiceConnection(params.port);
  const remoteServices = remoteConnection.services;
  const services = buildRemoteWorkspaceSessionServices(
    baseServicesForRemoteSessions,
    remoteServices,
    params.target,
  );
  registerRemoteWorkspaceSession({
    sessionId: params.sessionId,
    target: params.target,
    services,
    dispose: (reason) =>
      remoteConnection.dispose(reason ?? createRemoteWorkspaceDisconnectedError()),
  });
  // Confirm ready only after the store registers the new generation of services so callers waiting
  // on bind IPC immediately observe the bound remote session.
  notifyRemoteWorkspaceServicePortReady(params);
}

export function mountDesktopBusinessRoot(options: MountDesktopBusinessRootOptions): void {
  markStartupPhase("businessRootRender");
  const windowRole = parseDesktopWindowRole(options.windowRoleRaw);
  const platform = createDesktopPlatform({ isLocalDevelopmentRuntime: options.isLocalDevelopmentRuntime });
  const desktopPlatform = windowRole === "task" ? createTaskWindowPlatform(platform) : platform;

  const services = connectViaMessagePort(options.port);
  baseServicesForRemoteSessions = services;
  registerBaseWorkspaceServices(services);
  for (const entry of options.pendingRemotePorts) {
    registerRemoteWorkspaceServicePort(entry);
  }
  const settingService = options.supportsSettings ? services.settingService : undefined;

  const restartAfterCrash = () => {
    void window.orvlet?.executeDesktopCommand?.(DesktopCommandIds.RestartAfterCrash);
  };

  options.appRoot.render(
    <AppErrorBoundary isDesktop isMacDesktop={options.isMacDesktop} onRestart={restartAfterCrash}>
      <OrvletIntlProvider
        settingService={settingService}
        broadcastService={services.broadcastService}
        resolveSystemLocale={desktopPlatform.getSystemLocale}
      >
        <Root
          services={services}
          platform={desktopPlatform}
          isDesktop
          assistantCodeCommentCardsEnabled
          isMacDesktop={options.isMacDesktop}
          restoreSession={options.restoreSession}
          supportsSettings={options.supportsSettings}
          initialWorkspaceAbsPath={options.initialWorkspaceAbsPath}
          initialWorkspacePurpose={
            options.initialWorkspacePurpose === "conversation" ? "conversation" : "project"
          }
          unavailableWorkspacePath={options.unavailableWorkspacePath}
          initialTaskId={options.initialTaskId}
        />
      </OrvletIntlProvider>
    </AppErrorBoundary>,
  );
}

export { playTaskNotificationSound };
