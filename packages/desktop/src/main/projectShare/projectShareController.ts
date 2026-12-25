/* oxlint-disable eslint(max-lines) -- One project share: listener, pairing, members, scope, branches and relays. */
// Member-scoped shared projects in Main (specs/project-share-members-row1478.md): one project share at
// a time, its listener, the ephemeral certificate, single-use codes, up to four members with roles,
// the scope the host chose (tasks and files), branch owners and the latest projection of each shared
// task the sharing window reported. Main checks every member request against the scope and role
// before it relays anything to the sharing window, and never reads or changes task or file state
// itself. Nothing here is written to disk. Electron-free.
import { randomUUID } from "node:crypto";
import {
  COLLAB_MAX_NAME_CHARS,
  deriveRemoteDeviceName,
  normalizeProjectSharePath,
  normalizeRemoteDeviceName,
  PROJECT_SHARE_MAX_AGENTS_MD_CHARS,
  PROJECT_SHARE_MAX_BRANCHES_PER_MEMBER,
  PROJECT_SHARE_MAX_DURATION_MS,
  PROJECT_SHARE_MAX_MEMBERS,
  projectShareStartRequestSchema,
  type CollabTaskView,
  type ProjectShareFileKind,
  type ProjectShareRequest,
  type ProjectShareResult,
  type ProjectShareRole,
  type ProjectShareState,
  type ProjectShareTaskReport,
  type RemoteControlInterfaceOption,
} from "@orvlet/shared";
import {
  formatPairingCode,
  issueDeviceToken,
  RemoteControlPairing,
  RemoteControlRateLimiter,
  verifyDeviceToken,
} from "../remoteControl/remoteControlAuth.js";
import {
  certificateFingerprint,
  createRemoteControlCertificate,
  type RemoteControlCertificate,
} from "../remoteControl/remoteControlCertificate.js";
import { formatRemoteControlUrl, resolveRemoteControlListenAddress } from "../remoteControl/remoteControlNetwork.js";
import { VersionedValue } from "../remoteControl/remoteControlVersioned.js";
import {
  PROJECT_SHARE_LONG_POLL_MS,
  ProjectShareHttpError,
  startProjectShareListener,
  type ProjectShareHttpBackend,
  type ProjectShareListener,
  type ProjectShareMemberIdentity,
} from "./projectShareHttp.js";

export const PROJECT_SHARE_REQUEST_TIMEOUT_MS = 20_000;
const MAX_POSTS_PER_MINUTE = 30;
const NOT_SHARED = "Not shared.";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface ProjectShareControllerDeps {
  listInterfaces(): RemoteControlInterfaceOption[];
  now(): number;
  logger: Logger;
  onStateChanged(): void;
  /** Hands a member's request to the sharing window; false when that window is gone. */
  sendRequest(windowId: number, request: ProjectShareRequest): boolean;
  createCertificate?(address: string): Promise<RemoteControlCertificate>;
}

interface Member {
  id: string;
  name: string;
  tokenHash: string;
  joinedAt: number;
  role: ProjectShareRole;
  /** The policy person the host bound this member to (specs/role-budget-administration.md). */
  personId?: string;
  policyBindingRevision: number;
  abort: AbortController;
  postTimes: number[];
}

interface SharedTask {
  id: string;
  title: string;
  branchOf?: string;
  ownerId?: string;
  view: VersionedValue<CollabTaskView | null>;
  reported: boolean;
}

type Distributive<T> = T extends unknown ? Omit<T, "requestId" | "sessionId" | "memberId" | "member"> : never;
type RequestBody = Distributive<ProjectShareRequest>;

interface Session {
  id: string;
  workspaceKey: string;
  projectName: string;
  windowId: number;
  address: string;
  url: string;
  fingerprint: string;
  startedAt: number;
  endsAt: number;
  listener: ProjectShareListener | null;
  pairing: RemoteControlPairing;
  limiter: RemoteControlRateLimiter;
  members: Member[];
  tasks: Map<string, SharedTask>;
  files: Array<{ path: string; kind: ProjectShareFileKind }>;
  /** Bumped when membership, roles or the scope change; wakes every member's view poll. */
  list: VersionedValue<{ revision: number; ended: string | null }>;
  revision: number;
  pending: Map<string, { memberId: string; timer: ReturnType<typeof setTimeout>; resolve: (result: ProjectShareResult) => void }>;
}

const RESERVED_NAMES = ["host", "ai", "orvlet"];

function distinctName(name: string, taken: readonly Member[]): string {
  const used = new Set([...RESERVED_NAMES, ...taken.map((member) => member.name.toLowerCase())]);
  if (!used.has(name.toLowerCase())) return name;
  for (let index = 2; index <= PROJECT_SHARE_MAX_MEMBERS + 1; index += 1) {
    const suffix = ` (${index})`;
    const candidate = `${name.slice(0, COLLAB_MAX_NAME_CHARS - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return name;
}

export class ProjectShareController {
  private session: Session | null = null;
  private starting = false;
  private error: string | null = null;
  private endedReason: string | null = null;
  private operation: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: ProjectShareControllerDeps) {}

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.operation.then(run, run);
    this.operation = next.catch(() => undefined);
    return next;
  }

  getState(windowId: number | null): ProjectShareState {
    const session = this.session;
    const now = this.deps.now();
    const pairing = session && session.members.length < PROJECT_SHARE_MAX_MEMBERS ? session.pairing.current(now) : null;
    return {
      interfaces: this.deps.listInterfaces(),
      starting: this.starting,
      error: this.error,
      endedReason: this.endedReason,
      session: session
        ? {
            sessionId: session.id,
            workspaceKey: session.workspaceKey,
            projectName: session.projectName,
            url: session.url,
            fingerprint: session.fingerprint,
            invitation: pairing ? `${session.url}#fp=${session.fingerprint}&code=${formatPairingCode(pairing.code)}` : null,
            pairing: pairing ? { code: formatPairingCode(pairing.code), expiresAt: pairing.expiresAt } : null,
            startedAt: session.startedAt,
            endsAt: session.endsAt,
            members: session.members.map((member) => ({
              id: member.id,
              name: member.name,
              joinedAt: member.joinedAt,
              role: member.role,
              ...(member.personId ? { personId: member.personId } : {}),
            })),
            tasks: [...session.tasks.values()].map((task) => ({
              id: task.id,
              title: task.title,
              ...(task.branchOf ? { branchOf: task.branchOf } : {}),
              ...(task.ownerId ? { ownerId: task.ownerId } : {}),
              ...(task.reported && task.view.get().value === null ? { unavailable: true } : {}),
            })),
            files: session.files.map((file) => ({ ...file })),
            ownedHere: windowId !== null && windowId === session.windowId,
          }
        : null,
    };
  }

  private emit(): void {
    this.deps.onStateChanged();
  }

  private bump(session: Session): void {
    session.revision += 1;
    session.list.set({ revision: session.revision, ended: null });
    this.emit();
  }

  start(windowId: number, input: unknown): Promise<ProjectShareState> {
    return this.serialize(async () => {
      const parsed = projectShareStartRequestSchema.safeParse(input);
      if (!parsed.success) throw new Error("The project share settings are not valid.");
      const request = parsed.data;
      if (this.session) {
        this.error = "A project is already being shared. Stop sharing it first.";
        this.emit();
        return this.getState(windowId);
      }
      const resolved = resolveRemoteControlListenAddress(request.address, this.deps.listInterfaces());
      if (!resolved.ok) {
        this.error = resolved.error;
        this.emit();
        return this.getState(windowId);
      }
      this.starting = true;
      this.error = null;
      this.endedReason = null;
      this.emit();
      try {
        const certificate = await (this.deps.createCertificate ?? createRemoteControlCertificate)(resolved.address);
        const now = this.deps.now();
        const files = new Map<string, ProjectShareFileKind>();
        for (const file of request.files) files.set(file.path, files.get(file.path) ?? file.kind);
        const session: Session = {
          id: randomUUID(),
          workspaceKey: request.workspaceKey,
          projectName: request.projectName,
          windowId,
          address: resolved.address,
          url: "",
          fingerprint: certificateFingerprint(certificate.certificatePem),
          startedAt: now,
          endsAt: now + PROJECT_SHARE_MAX_DURATION_MS,
          listener: null,
          pairing: new RemoteControlPairing(),
          limiter: new RemoteControlRateLimiter(),
          members: [],
          tasks: new Map(
            request.tasks.map((task) => [task.id, { id: task.id, title: task.title, view: new VersionedValue<CollabTaskView | null>(null), reported: false }]),
          ),
          files: [...files].map(([path, kind]) => ({ path, kind })),
          list: new VersionedValue<{ revision: number; ended: string | null }>({ revision: 0, ended: null }),
          revision: 0,
          pending: new Map(),
        };
        try {
          session.listener = await startProjectShareListener({
            address: resolved.address,
            port: request.port,
            certificatePem: certificate.certificatePem,
            privateKeyPem: certificate.privateKeyPem,
            backend: this.backendFor(session),
            limiter: session.limiter,
            onError: (error) => this.deps.logger.warn("[project-share] request failed", error),
          });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          this.error =
            code === "EADDRINUSE" ? `Port ${request.port} is already in use. Choose another port.` : "Sharing could not start.";
          this.deps.logger.warn(`[project-share] ${this.error}`);
          return this.getState(windowId);
        }
        session.url = formatRemoteControlUrl(resolved.address, session.listener.port);
        session.pairing.start(now);
        this.session = session;
        this.deps.logger.info(
          `[project-share] sharing started on a ${resolved.kind} address, port ${session.listener.port}, ${session.tasks.size} tasks, ${session.files.length} files`,
        );
        return this.getState(windowId);
      } catch (error) {
        this.deps.logger.warn("[project-share] could not start", error);
        this.error = "Sharing could not start.";
        return this.getState(windowId);
      } finally {
        this.starting = false;
        this.emit();
      }
    });
  }

  stop(reason = "The host stopped sharing the project."): Promise<void> {
    return this.serialize(async () => {
      const session = this.session;
      if (!session) return;
      this.session = null;
      this.endedReason = reason;
      session.list.set({ revision: session.revision + 1, ended: reason });
      await new Promise((resolve) => setTimeout(resolve, 100));
      for (const member of session.members) member.abort.abort();
      for (const [requestId, pending] of session.pending) {
        clearTimeout(pending.timer);
        session.pending.delete(requestId);
        pending.resolve({ requestId, outcome: "failed", message: "The host stopped sharing the project." });
      }
      await session.listener?.close();
      this.deps.logger.info("[project-share] sharing ended");
      this.emit();
    });
  }

  setRole(windowId: number, memberId: string, role: ProjectShareRole): Promise<void> {
    return this.serialize(async () => {
      const session = this.session;
      const member = session?.windowId === windowId ? session.members.find((candidate) => candidate.id === memberId) : undefined;
      if (!session || !member) return;
      member.role = role;
      this.deps.logger.info(`[project-share] member role set to ${role}`);
      this.bump(session);
    });
  }

  /** Binds a member to a policy person; their runs and policy actions then name that person. */
  setPerson(windowId: number, memberId: string, personId: string | null): Promise<void> {
    return this.serialize(async () => {
      const session = this.session;
      const member = session?.windowId === windowId ? session.members.find((candidate) => candidate.id === memberId) : undefined;
      if (!session || !member) return;
      if ((member.personId ?? null) === personId) return;
      member.policyBindingRevision += 1;
      if (personId) member.personId = personId;
      else delete member.personId;
      this.deps.logger.info(`[project-share] member ${personId ? "bound to" : "unbound from"} a policy person`);
      this.bump(session);
    });
  }

  removeMember(windowId: number, memberId: string): Promise<void> {
    return this.serialize(async () => {
      const session = this.session;
      const member = session?.windowId === windowId ? session.members.find((candidate) => candidate.id === memberId) : undefined;
      if (!session || !member) return;
      this.dropMember(session, member);
      this.deps.logger.info("[project-share] member removed");
    });
  }

  private dropMember(session: Session, member: Member): void {
    session.members = session.members.filter((candidate) => candidate !== member);
    member.abort.abort();
    for (const [requestId, pending] of session.pending) {
      if (pending.memberId !== member.id) continue;
      clearTimeout(pending.timer);
      session.pending.delete(requestId);
      pending.resolve({ requestId, outcome: "failed", message: "You are no longer a member of this project share." });
    }
    if (session.members.length === 0) session.pairing.start(this.deps.now());
    this.bump(session);
  }

  renewCode(): Promise<void> {
    return this.serialize(async () => {
      const session = this.session;
      if (!session || session.members.length >= PROJECT_SHARE_MAX_MEMBERS) return;
      session.pairing.start(this.deps.now());
      this.emit();
    });
  }

  /** The sharing window's projection of one shared task; other windows and unknown tasks are ignored. */
  publishTask(windowId: number, report: ProjectShareTaskReport): void {
    const session = this.session;
    if (!session || session.windowId !== windowId || report.sessionId !== session.id) return;
    const task = session.tasks.get(report.taskId);
    if (!task) return;
    const wasUnavailable = task.reported && task.view.get().value === null;
    task.reported = true;
    task.view.set(report.view);
    if (report.view?.title && report.view.title !== task.title) task.title = report.view.title;
    if (wasUnavailable !== (report.view === null)) this.bump(session);
  }

  resolve(windowId: number, result: ProjectShareResult): void {
    const session = this.session;
    if (!session || session.windowId !== windowId) return;
    const pending = session.pending.get(result.requestId);
    if (!pending) return;
    session.pending.delete(result.requestId);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  forgetWindow(windowId: number): void {
    if (this.session?.windowId === windowId) void this.stop("The window that shared the project closed.");
  }

  tick(): Promise<void> {
    return this.serialize(async () => {
      const session = this.session;
      if (!session) return;
      if (this.deps.now() >= session.endsAt) {
        this.serializeLater(() => this.stop("Sharing ended after 8 hours."));
        return;
      }
      if (!this.deps.listInterfaces().some((option) => option.address === session.address)) {
        this.serializeLater(() => this.stop("The network address went away."));
        return;
      }
      this.emit();
    });
  }

  private serializeLater(run: () => Promise<void>): void {
    setTimeout(() => void run(), 0);
  }

  shutdown(): Promise<void> {
    return this.stop("Orvlet quit.");
  }

  // ── The member API of one session ──

  private relay(session: Session, member: Member, body: RequestBody): Promise<ProjectShareResult> {
    const requestId = randomUUID();
    return new Promise<ProjectShareResult>((resolve) => {
      const timer = setTimeout(() => {
        session.pending.delete(requestId);
        resolve({ requestId, outcome: "failed", message: "The host's Mac did not answer. Try again later." });
      }, PROJECT_SHARE_REQUEST_TIMEOUT_MS);
      session.pending.set(requestId, { memberId: member.id, timer, resolve });
      const sent = this.deps.sendRequest(session.windowId, {
        ...body,
        requestId,
        sessionId: session.id,
        memberId: member.id,
        member: member.name,
        ...(member.personId ? { personId: member.personId } : {}),
      } as ProjectShareRequest);
      if (!sent) {
        clearTimeout(timer);
        session.pending.delete(requestId);
        resolve({ requestId, outcome: "failed", message: "The host's window is not available." });
      }
    });
  }

  private backendFor(session: Session): ProjectShareHttpBackend {
    const active = () => this.session === session;
    const connected = (identity: ProjectShareMemberIdentity) =>
      active() ? session.members.find((member) => member.id === identity.id) : undefined;
    const requireMember = (identity: ProjectShareMemberIdentity): Member => {
      const member = connected(identity);
      if (!member) throw new ProjectShareHttpError(401, "You are no longer a member of this project share.");
      return member;
    };
    /** A shared task this member may see: shared by the host, or the member's own branch. */
    const visibleTask = (member: Member, taskId: string): SharedTask => {
      const task = session.tasks.get(taskId);
      if (!task || (task.ownerId !== undefined && task.ownerId !== member.id)) throw new ProjectShareHttpError(404, NOT_SHARED);
      return task;
    };
    const sharedFile = (path: string) => {
      const normalized = normalizeProjectSharePath(path);
      const file = normalized === null ? undefined : session.files.find((candidate) => candidate.path === normalized);
      if (!file) throw new ProjectShareHttpError(404, NOT_SHARED);
      return file;
    };
    const requireRole = (member: Member, roles: ProjectShareRole[], what: string) => {
      if (!roles.includes(member.role)) throw new ProjectShareHttpError(403, `Your role (${member.role}) does not let you ${what}.`);
    };
    const throttle = (member: Member) => {
      const now = this.deps.now();
      member.postTimes = member.postTimes.filter((at) => at > now - 60_000);
      if (member.postTimes.length >= MAX_POSTS_PER_MINUTE) throw new ProjectShareHttpError(429, "Slow down: at most 30 actions a minute.");
      member.postTimes.push(now);
    };
    const gone = AbortSignal.abort();
    return {
      now: () => this.deps.now(),
      join: (input) =>
        this.serialize(async () => {
          if (!active()) return { ok: false as const, reason: "noSession" as const };
          if (session.members.length >= PROJECT_SHARE_MAX_MEMBERS) return { ok: false as const, reason: "full" as const };
          const attempt = session.pairing.attempt(input.code, input.source, this.deps.now());
          if (!attempt.ok) {
            if (attempt.reason === "exhausted" || attempt.reason === "expired") this.emit();
            return attempt;
          }
          const issued = issueDeviceToken();
          const name = distinctName(normalizeRemoteDeviceName(input.name?.slice(0, 200), deriveRemoteDeviceName(input.userAgent)), session.members);
          session.members = [
            ...session.members,
            { id: issued.deviceId, name, tokenHash: issued.tokenHash, joinedAt: this.deps.now(), role: "read", policyBindingRevision: 0, abort: new AbortController(), postTimes: [] },
          ];
          this.deps.logger.info(`[project-share] member joined (${session.members.length} of ${PROJECT_SHARE_MAX_MEMBERS})`);
          this.bump(session);
          return { ok: true as const, token: issued.token, member: { id: issued.deviceId, name } };
        }),
      authenticate: (authorization) => {
        if (!active() || session.members.length === 0) return null;
        const member = verifyDeviceToken(authorization, session.members);
        return member ? { id: member.id, name: member.name } : null;
      },
      memberSignal: (identity) => connected(identity)?.abort.signal ?? gone,
      view: async (identity, after, signal) => {
        requireMember(identity);
        await session.list.wait(after, PROJECT_SHARE_LONG_POLL_MS, signal);
        const { version, value } = session.list.get();
        if (value.ended) return { version, ended: value.ended };
        const member = requireMember(identity);
        return {
          version,
          ended: null,
          project: { name: session.projectName },
          you: member.id,
          role: member.role,
          policyBindingRevision: member.policyBindingRevision,
          members: session.members.map((other) => ({ name: other.name, role: other.role })),
          tasks: [...session.tasks.values()]
            .filter((task) => task.ownerId === undefined || task.ownerId === member.id)
            .map((task) => ({
              id: task.id,
              title: task.title,
              ...(task.branchOf ? { branchOf: task.branchOf, mine: true } : {}),
              ...(task.reported && task.view.get().value === null ? { unavailable: true } : {}),
            })),
          files: session.files.map((file) => ({ ...file })),
        };
      },
      task: async (identity, taskId, after, signal) => {
        const task = visibleTask(requireMember(identity), taskId);
        await task.view.wait(after, PROJECT_SHARE_LONG_POLL_MS, signal);
        visibleTask(requireMember(identity), taskId);
        const { version, value } = task.view.get();
        return { version, task: value };
      },
      message: async (identity, taskId, text) => {
        const member = requireMember(identity);
        visibleTask(member, taskId);
        requireRole(member, ["chat", "edit"], "send messages");
        throttle(member);
        const result = await this.relay(session, member, { kind: "message", taskId, text });
        this.deps.logger.info(`[project-share] member message outcome=${result.outcome}`);
        return { outcome: result.outcome, ...(result.message ? { message: result.message } : {}) };
      },
      branch: async (identity, taskId) => {
        const member = requireMember(identity);
        visibleTask(member, taskId);
        requireRole(member, ["chat", "edit"], "branch conversations");
        const owned = [...session.tasks.values()].filter((task) => task.ownerId === member.id).length;
        if (owned >= PROJECT_SHARE_MAX_BRANCHES_PER_MEMBER) throw new ProjectShareHttpError(409, "You already have four branches. Continue one of them.");
        throttle(member);
        const result = await this.relay(session, member, { kind: "branch", taskId });
        this.deps.logger.info(`[project-share] member branch outcome=${result.outcome}`);
        if (result.outcome === "done" && result.taskId && active() && connected(identity)) {
          if (!session.tasks.has(result.taskId)) {
            session.tasks.set(result.taskId, {
              id: result.taskId,
              title: result.title ?? `Branch of ${session.tasks.get(taskId)?.title ?? "a conversation"}`,
              branchOf: taskId,
              ownerId: member.id,
              view: new VersionedValue<CollabTaskView | null>(null),
              reported: false,
            });
            this.bump(session);
          }
          return { outcome: "done", taskId: result.taskId };
        }
        return { outcome: result.outcome === "done" ? "failed" : result.outcome, ...(result.message ? { message: result.message } : {}) };
      },
      readFile: async (identity, path) => {
        const member = requireMember(identity);
        const file = sharedFile(path);
        const result = await this.relay(session, member, { kind: "readFile", path: file.path });
        if (result.outcome === "done" && result.content !== undefined && result.sha256) {
          return { path: file.path, kind: file.kind, content: result.content, sha256: result.sha256 };
        }
        throw new ProjectShareHttpError(result.outcome === "missing" ? 404 : 422, result.message ?? "The file could not be read.");
      },
      writeFile: async (identity, path, content, expectedSha256) => {
        const member = requireMember(identity);
        const file = sharedFile(path);
        requireRole(member, ["edit"], "edit files");
        if (file.kind === "instructions" && content.length > PROJECT_SHARE_MAX_AGENTS_MD_CHARS) {
          throw new ProjectShareHttpError(413, "AGENTS.md can be at most 256 KiB.");
        }
        throttle(member);
        const result = await this.relay(session, member, { kind: "writeFile", path: file.path, content, expectedSha256 });
        this.deps.logger.info(`[project-share] member file write outcome=${result.outcome}`);
        if (result.outcome === "done") return { status: "saved", sha256: result.sha256 ?? null };
        if (result.outcome === "conflict") return { status: "conflict", sha256: result.sha256 ?? null };
        return { status: "refused", message: result.message ?? "The file was not saved." };
      },
      policy: async (identity, action) => {
        const member = requireMember(identity);
        if (!member.personId) throw new ProjectShareHttpError(403, "The host has not linked you to a person in this Mac's roles, so you have no policy view.");
        const bindingRevision = member.policyBindingRevision;
        if (action.kind !== "policyView") throttle(member);
        const result = await this.relay(session, member, action);
        if (requireMember(identity).policyBindingRevision !== bindingRevision) {
          throw new ProjectShareHttpError(409, "Your link to a policy person changed. Refresh roles and budgets.");
        }
        if (result.outcome === "done" && result.policy) return result.policy;
        throw new ProjectShareHttpError(result.outcome === "refused" ? 403 : 422, result.message ?? "The policy owner did not answer.");
      },
      leave: (identity) => {
        void this.serialize(async () => {
          const member = connected(identity);
          if (!member) return;
          this.dropMember(session, member);
          this.deps.logger.info("[project-share] member left");
        });
      },
    };
  }
}
