// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Game playtest on the design canvas (specs/game-engine-playtest-loop.md, "In the app"; row 1529):
// a Godot project inside the task's project folder, a bounded headless playtest with scripted
// input, the observed defect, a repair proposal reviewed before/after, and only on Approve the edit
// and the identical repeat playtest that verifies it. Every call goes to the Host that owns the
// workspace through the artifact service.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GamePlaytestRequest, GamePlaytestResponse, GamePlaytestSession } from "@orvlet/shared/game-playtest-service";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { fieldClass } from "./MovieControls.js";

const STATE_TEXT: Record<GamePlaytestSession["state"], string> = {
  "first-run": "Playtest running",
  "no-defect": "No defect observed",
  "playtest-failed": "Playtest failed",
  "defect-observed": "Defect observed",
  "awaiting-approval": "Repair waiting for your approval",
  "repair-rejected": "Repair rejected",
  "repeat-run": "Repeat playtest running",
  "repair-verified": "Repair verified",
  "repair-unverified": "Repair not verified",
  "edit-refused": "Repair refused",
  refused: "Refused",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

function useGamePlaytest(tab: ArtifactSidePaneTab) {
  const { artifactService } = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const scope = useMemo(
    () => ({ taskId: tab.taskId, workspacePath: tab.workspacePath, ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}) }),
    [tab.taskId, tab.workspacePath, tab.workspaceIdentity],
  );
  const [busy, setBusy] = useState(false);
  const call = useCallback(
    async <T extends GamePlaytestResponse>(request: GamePlaytestRequest, options: { quiet?: boolean; concurrent?: boolean } = {}): Promise<T | null> => {
      if (!artifactService?.gamePlaytest) return null;
      if (!options.concurrent) setBusy(true);
      try {
        return (await artifactService.gamePlaytest({ ...scope, request })) as T;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        logger.warn("[game-playtest] request failed", { kind: request.kind });
        if (!options.quiet) toast(text, { variant: "warning" });
        return null;
      } finally {
        if (!options.concurrent) setBusy(false);
      }
    },
    [artifactService, scope],
  );
  return { available: Boolean(artifactService?.gamePlaytest), call, busy };
}

export function GamePlaytestBar({ tab }: { tab: ArtifactSidePaneTab }) {
  const platform = usePlatform();
  const playtest = useGamePlaytest(tab);
  const [projectRoot, setProjectRoot] = useState(tab.workspacePath);
  const [binaryPath, setBinaryPath] = useState("");
  const [binary, setBinary] = useState<Extract<GamePlaytestResponse, { kind: "status" }>["binary"] | null>(null);
  const [supportedGodot, setSupportedGodot] = useState<readonly string[]>(["4.8+", "4.4"]);
  const [sessions, setSessions] = useState<GamePlaytestSession[]>([]);
  const [sessionId, setSessionId] = useState("");
  const [session, setSession] = useState<GamePlaytestSession | null>(null);
  const [repairPath, setRepairPath] = useState("");
  const running = useRef<string | null>(null);
  const call = playtest.call;

  const refresh = useCallback(async () => {
    const listed = await call<Extract<GamePlaytestResponse, { kind: "sessions" }>>({ kind: "list" }, { quiet: true, concurrent: true });
    if (listed) setSessions(listed.sessions);
  }, [call]);
  const checkBinary = useCallback(async () => {
    const status = await call<Extract<GamePlaytestResponse, { kind: "status" }>>(
      { kind: "status", ...(binaryPath.trim().startsWith("/") ? { binaryPath: binaryPath.trim() } : {}) },
      { quiet: true, concurrent: true },
    );
    if (status) {
      setBinary(status.binary);
      setSupportedGodot(status.supported.godot);
    }
  }, [binaryPath, call]);
  useEffect(() => {
    if (!playtest.available) return;
    void refresh();
    void checkBinary();
  }, [checkBinary, playtest.available, refresh]);
  useEffect(() => {
    const chosen = sessions.find((entry) => entry.id === sessionId);
    if (chosen) setSession(chosen);
  }, [sessionId, sessions]);
  useEffect(() => {
    const defect = session?.runs[0]?.defects[0]?.path;
    if (defect && !repairPath) setRepairPath(defect.replace(/^res:\/\//u, ""));
  }, [repairPath, session]);

  if (!playtest.available) return null;
  const show = (next: Extract<GamePlaytestResponse, { kind: "session" }> | null) => {
    if (!next) return;
    setSession(next.session);
    setSessionId(next.session.id);
    void refresh();
  };
  const start = async () => {
    running.current = "start";
    show(
      await call({ kind: "start", projectRoot: projectRoot.trim(), ...(binaryPath.trim().startsWith("/") ? { binaryPath: binaryPath.trim() } : {}) }),
    );
    running.current = null;
  };
  const propose = async () => {
    if (!session) return;
    const replacementFile = await platform.selectFile();
    if (!replacementFile) return;
    show(await call({ kind: "proposeRepair", sessionId: session.id, path: repairPath.trim(), replacementFile }));
  };
  const decide = async (approve: boolean) => {
    if (!session) return;
    show(await call({ kind: "decideRepair", sessionId: session.id, approve }));
  };
  const cancel = () => {
    const id = session?.id ?? sessions.find((entry) => entry.state === "first-run" || entry.state === "repeat-run")?.id;
    if (id) void call({ kind: "cancel", sessionId: id }, { concurrent: true }).then(() => void refresh());
  };

  return (
    <details className="border-b border-border px-2 py-1 text-ui-sm" data-testid="game-playtest">
      <summary className="cursor-pointer text-foreground-subtle">Game playtest</summary>
      <div className="space-y-1 py-1">
        <p className="text-ui-xs text-foreground-subtle">
          A bounded, headless Godot playtest of a project inside this task&apos;s folder, with scripted input. A repair changes a script only after you approve
          it here, and counts only when the same playtest then passes. Orvlet installs no engine.
        </p>
        <div className="flex flex-wrap items-center gap-1">
          <label className="flex items-center gap-1 text-ui-xs">
            <span>Game project</span>
            <input aria-label="Game project folder" data-testid="game-playtest-project" className={`${fieldClass} w-72`} value={projectRoot} onChange={(event) => setProjectRoot(event.target.value)} />
          </label>
          <Button
            size="xs"
            variant="outline"
            disabled={playtest.busy}
            onClick={() => void platform.selectDirectory().then((chosen) => chosen && setProjectRoot(chosen))}
            data-testid="game-playtest-choose-project"
          >
            Choose…
          </Button>
          <label className="flex items-center gap-1 text-ui-xs">
            <span>Godot binary</span>
            <input
              aria-label="Godot binary"
              data-testid="game-playtest-binary"
              placeholder="ORVLET_GODOT_PATH, /Applications/Godot.app, or godot on PATH"
              className={`${fieldClass} w-72`}
              value={binaryPath}
              onChange={(event) => setBinaryPath(event.target.value)}
              onBlur={() => void checkBinary()}
            />
          </label>
          <Button size="xs" disabled={playtest.busy || !projectRoot.trim()} onClick={() => void start()} data-testid="game-playtest-start">
            Start playtest
          </Button>
          {playtest.busy ? (
            <Button size="xs" variant="outline" onClick={cancel} data-testid="game-playtest-cancel">
              Cancel
            </Button>
          ) : null}
        </div>
        <p className="text-ui-xs" data-testid="game-playtest-binary-status" data-found={binary?.ok ? "yes" : "no"}>
          {binary ? (binary.ok ? `Godot found (${binary.source}): ${binary.path}` : binary.detail) : "Looking for Godot…"}
          {supportedGodot.length > 0 ? ` · Supported: Godot ${supportedGodot.join(", ")}` : ""}
        </p>
        {sessions.length > 0 ? (
          <Select value={toSelectValue(session?.id ?? "")} onValueChange={(value) => setSessionId(fromSelectValue(value))}>
            <SelectTrigger aria-label="Playtest" data-testid="game-playtest-select" className="w-full justify-between">
              <SelectValue placeholder="Select a playtest" />
            </SelectTrigger>
            <SelectContent>
              {sessions.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {`${entry.createdAt.slice(0, 19).replace("T", " ")} · ${STATE_TEXT[entry.state]}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {session ? (
          <SessionView
            session={session}
            busy={playtest.busy}
            repairPath={repairPath}
            onRepairPath={setRepairPath}
            onPropose={() => void propose()}
            onDecide={(approve) => void decide(approve)}
          />
        ) : null}
      </div>
    </details>
  );
}

function SessionView({
  session,
  busy,
  repairPath,
  onRepairPath,
  onPropose,
  onDecide,
}: {
  session: GamePlaytestSession;
  busy: boolean;
  repairPath: string;
  onRepairPath: (value: string) => void;
  onPropose: () => void;
  onDecide: (approve: boolean) => void;
}) {
  return (
    <div className="space-y-1" data-testid="game-playtest-session" data-state={session.state}>
      <p className="text-ui-xs" role="status" data-testid="game-playtest-state" data-state={session.state}>
        <span className="font-medium">{STATE_TEXT[session.state]}</span> · {session.detail}
      </p>
      {session.binary ? (
        <p className="text-ui-xs text-foreground-subtle" data-testid="game-playtest-engine">
          Godot {session.binary.version} · seed {session.budget.seed} · {session.budget.inputEvents} input events over {session.budget.frames} frames ·{" "}
          {session.budget.seconds} s budget · headless
        </p>
      ) : null}
      {session.runs.length > 0 ? (
        <table className="w-full table-fixed text-ui-xs" data-testid="game-playtest-runs">
          <thead>
            <tr className="text-left text-foreground-subtle">
              <th className="w-40">Run</th>
              <th className="w-24">State</th>
              <th className="w-12">Exit</th>
              <th className="w-16">Inputs</th>
              <th>Observed</th>
            </tr>
          </thead>
          <tbody>
            {session.runs.map((run) => (
              <tr key={run.runId} data-testid="game-playtest-run" data-run-state={run.state} data-defects={run.defects.map((defect) => defect.defectId).join(",")}>
                <td className="font-mono">{run.runId}</td>
                <td>{run.state}</td>
                <td>{run.exitCode ?? "—"}</td>
                <td>{run.inputEvents.length}</td>
                <td>
                  {run.defects.length > 0
                    ? run.defects.map((defect) => `${defect.defectId}${defect.path ? ` in ${defect.path}` : ""}${defect.frame !== undefined ? ` at frame ${defect.frame}` : ""}`).join("; ")
                    : run.scriptErrors.length > 0
                      ? run.scriptErrors.map((error) => error.message).join("; ")
                      : run.playtestOk
                        ? `clean (${run.framesObserved ?? "?"} frames)`
                        : "nothing reported"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {session.state === "defect-observed" || session.state === "repair-rejected" ? (
        <div className="flex flex-wrap items-center gap-1">
          <label className="flex items-center gap-1 text-ui-xs">
            <span>Script to repair</span>
            <input aria-label="Script to repair" data-testid="game-playtest-repair-path" className={`${fieldClass} w-40`} value={repairPath} onChange={(event) => onRepairPath(event.target.value)} />
          </label>
          <Button size="xs" variant="outline" disabled={busy || !repairPath.trim()} onClick={onPropose} data-testid="game-playtest-propose">
            Propose repair from file…
          </Button>
        </div>
      ) : null}
      {session.proposal ? (
        <div className="space-y-1 rounded border border-border p-1" data-testid="game-playtest-proposal" data-decided={session.proposal.decision ? (session.proposal.decision.approved ? "approved" : "rejected") : "pending"}>
          <p className="text-ui-xs">
            Repair of <span className="font-mono">{session.proposal.path}</span>: sha256 {session.proposal.beforeSha256.slice(0, 12)}… → {session.proposal.afterSha256.slice(0, 12)}…
          </p>
          <div className="grid grid-cols-2 gap-1">
            <pre className="max-h-48 overflow-auto rounded bg-muted p-1 text-ui-xs" data-testid="game-playtest-before">
              {session.proposal.before}
            </pre>
            <pre className="max-h-48 overflow-auto rounded bg-muted p-1 text-ui-xs" data-testid="game-playtest-after">
              {session.proposal.after}
            </pre>
          </div>
          {session.state === "awaiting-approval" ? (
            <div className="flex gap-1">
              <Button size="xs" disabled={busy} onClick={() => onDecide(true)} data-testid="game-playtest-approve">
                Approve repair
              </Button>
              <Button size="xs" variant="outline" disabled={busy} onClick={() => onDecide(false)} data-testid="game-playtest-reject">
                Reject
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {session.verification ? (
        <p className="text-ui-xs" data-testid="game-playtest-verification" data-ok={session.verification.ok ? "yes" : "no"}>
          {session.verification.ok ? "Verified: the repeat playtest with the same seed and input no longer observes the defect." : `Not verified: ${session.verification.reason}.`}
          {session.edit?.checkpointPath ? ` The original script is kept at ${session.edit.checkpointPath}.` : ""}
        </p>
      ) : null}
    </div>
  );
}
