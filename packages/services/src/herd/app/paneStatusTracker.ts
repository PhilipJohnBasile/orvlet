import type { OrvletPaneSnapshot, OrvletPaneView, PaneReport, PaneStatusPorts } from "./paneStatusPorts.js";
export type { OrvletPaneSnapshot, OrvletPaneView, PaneReport, PaneStatusPorts } from "./paneStatusPorts.js";
// Status of Orvlet's own terminal panes (specs/herd.md, "Status"): the agent in each pane (from its
// foreground program) and its state (from herdr's manifests on the screen and terminal title). A
// working → idle change is shown as done until the pane is viewed. Samples only while watched.
import { compileManifest, detectAgentState, identifyAgent, type CompiledManifest } from "../domain/agentDetection.js";
import { BUNDLED_AGENT_MANIFESTS } from "../domain/bundledManifests.generated.js";
import type { HerdAgentStatus } from "../domain/herdView.js";
import { lastOscProgress, lastOscTitle } from "../domain/paneScreen.js";
import { PaneNotificationParser, type PaneNotificationStatus } from "../domain/paneNotifications.js";
import { PROGRAM_STATUS_REPORT_SOURCE, programStatusTransition, type ProgramStatusEvent } from "../domain/programStatusReport.js";

const REPORT_TTL_MS = 30 * 60_000;
const NOTIFICATION_TTL_MS = 30_000;

interface PaneNotificationState {
  status: PaneNotificationStatus;
  receivedAt: number;
  expiresAt: number;
  dataVersion: number;
  latched: boolean;
}

interface PaneDataSubscription {
  owner: string;
  parser: PaneNotificationParser;
  dispose(): void;
}

const SAMPLE_MS = 2_000;
let compiledManifests: CompiledManifest[] | null = null;
const manifests = () => (compiledManifests ??= BUNDLED_AGENT_MANIFESTS.map(compileManifest));

export class PaneStatusTracker {
  private watchers = new Set<(panes: OrvletPaneView[]) => void>();
  private timer: { cancel(): void } | null = null;
  private previous = new Map<string, HerdAgentStatus>();
  private paneOwners = new Map<string, string>();
  private views: OrvletPaneView[] = [];
  private signalVersions = new Map<string, number>();
  private sampling: Promise<OrvletPaneView[]> | null = null;
  private reports = new Map<string, PaneReport>();
  private dataSubscriptions = new Map<string, PaneDataSubscription>();
  private dataVersions = new Map<string, number>();
  private notificationStates = new Map<string, PaneNotificationState>();
  private inspectLatchedNotifications = false;

  constructor(private readonly ports: PaneStatusPorts) {}

  private now(): number {
    return this.ports.now?.() ?? Date.now();
  }

  current(): OrvletPaneView[] {
    return this.views;
  }

  watch(listener: (panes: OrvletPaneView[]) => void): () => void {
    if (this.watchers.size === 0) this.inspectLatchedNotifications = true;
    this.watchers.add(listener);
    if (!this.timer) {
      this.timer = this.ports.setInterval(() => void this.sample().catch(() => undefined), SAMPLE_MS);
      void this.sample().catch(() => undefined);
    }
    return () => {
      this.watchers.delete(listener);
      if (this.watchers.size === 0) {
        this.timer?.cancel();
        this.timer = null;
        this.stopFollowingPaneData();
      }
    };
  }

  /** An explicit report decides the pane's status until released, replaced or 30 minutes old. */
  report(terminalId: string, report: PaneReport): void {
    this.notificationStates.delete(terminalId);
    this.reports.set(terminalId, report);
    if (this.now() - report.at <= REPORT_TTL_MS) this.publishSignal(terminalId, report.state);
  }

  release(terminalId: string, source: string): void {
    if (this.reports.get(terminalId)?.source === source) this.reports.delete(terminalId);
  }

  /** The user viewed the pane: a latched done becomes idle. */
  acknowledge(terminalId: string): void {
    if (this.previous.get(terminalId) !== "done") return;
    this.notificationStates.delete(terminalId);
    const seen = programStatusTransition(this.reports.get(terminalId), { kind: "seen" }, undefined, this.now());
    if (seen.action === "set") this.reports.set(terminalId, seen.report); // a program's done, now idle
    this.previous.set(terminalId, "idle");
    this.views = this.views.map((view) =>
      view.terminalId === terminalId ? { ...view, status: "idle" } : view,
    );
    this.emit();
  }

  sample(): Promise<OrvletPaneView[]> {
    if (this.sampling) return this.sampling;
    const sampling = this.sampleCurrentPanes();
    this.sampling = sampling;
    void sampling.then(
      () => {
        if (this.sampling === sampling) this.sampling = null;
      },
      () => {
        if (this.sampling === sampling) this.sampling = null;
      },
    );
    return sampling;
  }

  private async sampleCurrentPanes(): Promise<OrvletPaneView[]> {
    const maxAttempts = 3;
    let panes = this.ports.listPanes();
    let sampledViews: OrvletPaneView[] = [];
    let sampledOwners = new Map<string, string>();
    const inspectLatchedNotifications =
      this.watchers.size > 0 && this.inspectLatchedNotifications;
    this.inspectLatchedNotifications = false;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      this.reconcilePaneOwners(panes);
      if (this.watchers.size > 0) this.followPaneData(panes);
      sampledOwners = new Map(panes.map((pane) => [pane.terminalId, this.ownerOf(pane)]));
      const signalVersions = new Map(this.signalVersions);
      sampledViews = await Promise.all(
        panes.map((pane) => this.classify(pane, inspectLatchedNotifications)),
      );

      sampledViews = this.protectSignals(sampledViews, signalVersions);
      const currentPanes = this.ports.listPanes();
      if (this.samePaneOwners(panes, currentPanes)) {
        this.reconcilePaneOwners(currentPanes);
        return this.publish(sampledViews);
      }
      panes = currentPanes;
    }

    // A continuously changing pane set can exhaust the retry budget. Keep only classifications
    // that still belong to the current terminal owner; the next scheduled sample fills new panes.
    const currentPanes = this.ports.listPanes();
    this.reconcilePaneOwners(currentPanes);
    const currentOwners = new Map(currentPanes.map((pane) => [pane.terminalId, this.ownerOf(pane)]));
    const currentViews = sampledViews.filter(
      (view) => currentOwners.get(view.terminalId) === sampledOwners.get(view.terminalId),
    );
    return this.publish(currentViews);
  }

  private ownerOf(pane: OrvletPaneSnapshot): string {
    return JSON.stringify([pane.workspaceKey, pane.pid]);
  }

  private samePaneOwners(left: OrvletPaneSnapshot[], right: OrvletPaneSnapshot[]): boolean {
    return (
      left.length === right.length &&
      left.every(
        (pane, index) =>
          pane.terminalId === right[index]?.terminalId &&
          this.ownerOf(pane) === this.ownerOf(right[index]!),
      )
    );
  }

  private reconcilePaneOwners(panes: OrvletPaneSnapshot[]): void {
    const currentOwners = new Map(panes.map((pane) => [pane.terminalId, this.ownerOf(pane)]));
    const trackedIds = new Set([
      ...this.paneOwners.keys(),
      ...this.previous.keys(),
      ...this.reports.keys(),
      ...this.dataVersions.keys(),
      ...this.notificationStates.keys(),
      ...this.signalVersions.keys(),
      ...this.dataSubscriptions.keys(),
    ]);
    for (const terminalId of trackedIds) {
      const previousOwner = this.paneOwners.get(terminalId);
      const currentOwner = currentOwners.get(terminalId);
      if (currentOwner === undefined || (previousOwner !== undefined && previousOwner !== currentOwner)) {
        this.previous.delete(terminalId);
        this.signalVersions.delete(terminalId);
        this.views = this.views.filter((view) => view.terminalId !== terminalId);
        this.reports.delete(terminalId);
        this.dataVersions.delete(terminalId);
        this.notificationStates.delete(terminalId);
        const subscription = this.dataSubscriptions.get(terminalId);
        if (subscription) {
          subscription.parser.dispose();
          subscription.dispose();
          this.dataSubscriptions.delete(terminalId);
        }
      }
    }
    this.paneOwners = currentOwners;
  }

  private signalView(view: OrvletPaneView, status: HerdAgentStatus): OrvletPaneView {
    const report = this.reports.get(view.terminalId);
    const fresh = report && this.now() - report.at <= REPORT_TTL_MS ? report : undefined;
    status = fresh?.state ?? status;
    // A program status `idle` means idle (a cancelled run); it reports `done` itself.
    if (status === "idle" && fresh?.source !== PROGRAM_STATUS_REPORT_SOURCE && ["working", "done"].includes(this.previous.get(view.terminalId) ?? view.status)) status = "done";
    if (!fresh && status === "done") { const notification = this.notificationStates.get(view.terminalId); if (notification) notification.latched = true; }
    this.previous.set(view.terminalId, status);
    return { ...view, agent: fresh?.agent ?? view.agent, status, message: fresh?.message };
  }

  private publishSignal(terminalId: string, status: HerdAgentStatus): void {
    this.signalVersions.set(terminalId, (this.signalVersions.get(terminalId) ?? 0) + 1);
    this.views = this.views.map((view) => view.terminalId === terminalId && (view.agent || this.reports.has(terminalId))
      ? this.signalView(view, status) : view);
    this.emit();
  }

  private protectSignals(views: OrvletPaneView[], versions: Map<string, number | undefined>): OrvletPaneView[] {
    return views.map((view) => {
      if (this.signalVersions.get(view.terminalId) === versions.get(view.terminalId)) return view;
      const live = this.views.find((current) => current.terminalId === view.terminalId && current.workspaceKey === view.workspaceKey);
      if (live) { this.previous.set(view.terminalId, live.status); return live; }
      const status = this.reports.get(view.terminalId)?.state ?? this.notificationStates.get(view.terminalId)?.status;
      return status && (view.agent || this.reports.has(view.terminalId)) ? this.signalView(view, status) : view;
    });
  }

  private publish(views: OrvletPaneView[]): OrvletPaneView[] {
    this.views = views;
    this.emit();
    return views;
  }

  private emit() {
    for (const listener of this.watchers) listener(this.views);
  }

  private followPaneData(panes: OrvletPaneSnapshot[]): void {
    if (!this.ports.onDynamicData) return;
    for (const pane of panes) {
      const owner = this.ownerOf(pane);
      const existing = this.dataSubscriptions.get(pane.terminalId);
      if (existing?.owner === owner) continue;
      if (existing) {
        existing.parser.dispose();
        existing.dispose();
        this.dataSubscriptions.delete(pane.terminalId);
      }
      let active = true;
      const current = () =>
        active && this.ports.listPanes().some((entry) => entry.terminalId === pane.terminalId && this.ownerOf(entry) === owner);
      const parser = new PaneNotificationParser({
        onProgramStatus: (report) => current() && this.programSignal(pane.terminalId, { kind: "report", report }),
        onPrompt: () => current() && this.programSignal(pane.terminalId, { kind: "prompt" }),
      });
      const subscription = this.ports.onDynamicData(pane.terminalId, (data) => {
        if (!active || !this.ports.listPanes().some((current) => current.terminalId === pane.terminalId && this.ownerOf(current) === owner)) return;
        const dataVersion = (this.dataVersions.get(pane.terminalId) ?? 0) + 1;
        this.dataVersions.set(pane.terminalId, dataVersion);
        for (const status of parser.push(data)) {
          const receivedAt = this.now();
          this.notificationStates.set(pane.terminalId, {
            status,
            receivedAt,
            expiresAt: receivedAt + NOTIFICATION_TTL_MS,
            dataVersion,
            latched: false,
          });
          this.publishSignal(pane.terminalId, status);
        }
      });
      this.dataSubscriptions.set(pane.terminalId, {
        owner,
        parser,
        dispose: () => {
          active = false;
          subscription.dispose();
        },
      });
      this.dataVersions.set(pane.terminalId, this.dataVersions.get(pane.terminalId) ?? 0);
    }
  }

  /** OSC 7501 reports and prompt marks of the pane's program (specs/program-status-osc7501.md). */
  private programSignal(terminalId: string, event: ProgramStatusEvent): void {
    const agent = this.views.find((view) => view.terminalId === terminalId)?.agent ?? undefined;
    const next = programStatusTransition(this.reports.get(terminalId), event, agent, this.now());
    if (next.action === "set") this.report(terminalId, next.report as PaneReport);
    if (next.action === "drop" && this.reports.delete(terminalId)) void this.sample().catch(() => undefined);
  }

  private stopFollowingPaneData(): void {
    for (const { parser, dispose } of this.dataSubscriptions.values()) {
      parser.dispose();
      dispose();
    }
    this.dataSubscriptions.clear();
    for (const [terminalId, notification] of this.notificationStates) {
      if (notification.status === "blocked" || !notification.latched)
        this.notificationStates.delete(terminalId);
    }
  }

  private async classify(
    pane: OrvletPaneSnapshot,
    inspectLatchedNotifications: boolean,
  ): Promise<OrvletPaneView> {
    const signalVersion = this.signalVersions.get(pane.terminalId);
    const command = pane.pid ? await this.ports.foregroundCommand(pane.pid) : null;
    const title = lastOscTitle(pane.raw);
    const before = this.previous.get(pane.terminalId);
    const report = this.reports.get(pane.terminalId);
    if (report && this.now() - report.at > REPORT_TTL_MS) this.reports.delete(pane.terminalId);
    const fresh = this.reports.get(pane.terminalId);
    if (fresh) {
      let status: HerdAgentStatus = fresh.state;
      if (status === "idle" && fresh.source !== PROGRAM_STATUS_REPORT_SOURCE && (before === "working" || before === "done")) status = "done";
      this.previous.set(pane.terminalId, status);
      return {
        terminalId: pane.terminalId,
        workspaceKey: pane.workspaceKey,
        cwd: pane.cwd,
        agent: fresh.agent,
        status,
        title: title || null,
        ...(fresh.message ? { message: fresh.message } : {}),
      };
    }
    const agent = command ? identifyAgent(command) : null;
    const notification = this.notificationStates.get(pane.terminalId);
    if (notification && !notification.latched && this.now() > notification.expiresAt) {
      this.notificationStates.delete(pane.terminalId);
    }
    const freshNotification = this.notificationStates.get(pane.terminalId);
    let status: HerdAgentStatus = "unknown";
    if (agent) {
      const screen = (await this.ports.renderScreen(pane.raw, pane.cols, pane.rows)).join("\n");
      if (this.signalVersions.get(pane.terminalId) !== signalVersion) {
        return this.protectSignals([{ terminalId: pane.terminalId, workspaceKey: pane.workspaceKey,
          cwd: pane.cwd, agent, status: before ?? "unknown", title: title || null }],
        new Map([[pane.terminalId, signalVersion]]))[0]!;
      }
      const detected = detectAgentState(manifests(), agent, {
        screen,
        oscTitle: title,
        oscProgress: lastOscProgress(pane.raw),
      });
      if (freshNotification?.status === "done") {
        const hasLaterOutput =
          (this.dataVersions.get(pane.terminalId) ?? 0) > freshNotification.dataVersion;
        if (!freshNotification.latched && this.now() <= freshNotification.expiresAt) {
          freshNotification.latched = true;
          status = "done";
        } else if (
          freshNotification.latched &&
          (inspectLatchedNotifications || hasLaterOutput) &&
          !detected.skipStateUpdate &&
          (detected.state === "working" || detected.state === "blocked")
        ) {
          this.notificationStates.delete(pane.terminalId);
          status = detected.state;
        } else {
          status = "done";
        }
      } else if (freshNotification?.status === "blocked") {
        const hasLaterOutput =
          (this.dataVersions.get(pane.terminalId) ?? 0) > freshNotification.dataVersion;
        if (
          hasLaterOutput &&
          !detected.skipStateUpdate &&
          (detected.state === "working" || detected.state === "blocked")
        ) {
          this.notificationStates.delete(pane.terminalId);
          status = detected.state;
        } else {
          status = "blocked";
        }
      } else {
        status = detected.skipStateUpdate && before ? before : detected.state;
        if (status === "idle" && (before === "working" || before === "done")) status = "done";
      }
    } else {
      this.notificationStates.delete(pane.terminalId);
    }
    this.previous.set(pane.terminalId, status);
    return {
      terminalId: pane.terminalId,
      workspaceKey: pane.workspaceKey,
      cwd: pane.cwd,
      agent,
      status,
      title: title || null,
    };
  }
}
