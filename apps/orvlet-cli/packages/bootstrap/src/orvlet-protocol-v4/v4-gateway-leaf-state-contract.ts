import type { AttachmentUploadRegistry } from "./attachment-upload-registry.js";
import type { ColdSessionResumeCoordinator } from "./cold-session-resume.js";
import type { CommandInbox } from "./command-inbox.js";
import type { ConversationTopicPublisher } from "./conversation-topic-publisher.js";
import type { SessionsIndexFanoutThrottle } from "./sessions-index-fanout-throttle.js";
import type { SessionsIndexPublisherRegistry } from "./sessions-index-publisher-registry.js";
import type { V4GatewayHost } from "./v4-gateway-leaf-host-contract.js";
import type {
  BinaryReadCacheEntry,
  FlushState,
  HydrationBuffer,
  ProjectionEventCommitWaiter,
  RawSequenceState,
} from "./v4-gateway-leaf-types.js";
import type { WorkspaceConfigPublisher } from "./workspace-config-publisher.js";

export abstract class ConversationV4GatewayStateContract {
  protected abstract readonly publishers: Map<string, ConversationTopicPublisher>;
  protected abstract readonly indexPublishers: SessionsIndexPublisherRegistry;
  protected abstract readonly configPublishers: Map<string, WorkspaceConfigPublisher>;
  protected abstract readonly hydratedSessions: Set<string>;
  protected abstract readonly hydrationInFlight: Map<string, Promise<ConversationTopicPublisher>>;
  protected abstract readonly readyFlights: Map<string, Promise<ConversationTopicPublisher>>;
  protected abstract readonly hydrationBuffers: Map<string, HydrationBuffer>;
  protected abstract readonly rawSequenceStates: Map<string, RawSequenceState>;
  protected abstract readonly projectionEventCommitWaiters: Map<
    string,
    Map<string, Set<ProjectionEventCommitWaiter>>
  >;
  protected abstract readonly detachedLiveSessions: Set<string>;
  protected abstract readonly detachedChildParent: Map<string, string>;
  protected abstract readonly detachedChildrenByParent: Map<string, Set<string>>;
  protected abstract readonly detachedTerminalAt: Map<string, number>;
  protected abstract readonly coldResume: ColdSessionResumeCoordinator;
  protected abstract readonly flushStates: Map<string, FlushState>;
  protected abstract readonly controlReservations: WeakSet<object>;
  protected abstract readonly pausedConnections: Set<string>;
  protected abstract readonly projectionFaultedSessions: Set<string>;
  protected abstract readonly inbox: CommandInbox;
  protected abstract readonly attachmentUploads: AttachmentUploadRegistry;
  protected abstract readonly binaryReadCache: Map<string, BinaryReadCacheEntry>;
  protected abstract binaryReadCacheBytes: number;
  protected abstract readonly indexFanoutThrottle: SessionsIndexFanoutThrottle;
  protected abstract readonly attachmentPruneTimer: ReturnType<typeof setInterval>;
  protected abstract readonly now: () => number;
  protected abstract readonly createLogEpoch: (sessionId: string) => string;
  protected abstract disposed: boolean;
  protected abstract readonly host: V4GatewayHost;
}
