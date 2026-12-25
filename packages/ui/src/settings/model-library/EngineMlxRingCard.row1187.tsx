import { useEffect, useState } from "react";
import { FolderOpenIcon, Loader2Icon, PlayIcon, SendIcon, SquareIcon } from "lucide-react";
import type { MlxRingLocalRanks, MlxRingRankStatus, MlxRingState } from "@orvlet/shared/orvlet-engine-mlx-ring";
import { describeMlxRingPlanPreview, mlxRingLinkWarnings } from "@orvlet/shared/orvlet-engine-mlx-ring";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { StatusDot, type StatusDotTone } from "@/settings/StatusDot.js";
import { useMlxRingGroup } from "./useMlxRingGroup.row1187.js";

const FAILURE_LABELS: Record<string, string> = {
  peer_lost: "Peer lost",
  cancelled: "Cancelled",
  timeout: "Timed out",
  peer_authentication_failed: "Pairing key rejected",
  config_mismatch: "Configuration mismatch",
  rank_mismatch: "Rank mismatch",
  busy_service: "Endpoint busy",
  invalid_input: "Not accepted",
  exited: "Exited",
};

/** The short state a rank row shows. */
export function mlxRingRankLabel(status: MlxRingRankStatus): string {
  switch (status.state) {
    case "starting":
      return "Starting";
    case "joined":
      return "Joined the group";
    case "loaded":
      return status.layers ? `Loaded layers ${status.layers}` : "Loaded";
    case "ready":
      return "Ready";
    case "serving":
      return `Serving (${status.turns ?? 0} ${status.turns === 1 ? "turn" : "turns"})`;
    case "stopped":
      return "Stopped";
    case "failed":
      return FAILURE_LABELS[status.code ?? ""] ?? "Failed";
  }
}

function rankTone(status: MlxRingRankStatus): StatusDotTone {
  if (status.state === "ready" || status.state === "serving") return "green";
  if (status.state === "failed") return status.code === "cancelled" ? "muted" : "red";
  if (status.state === "stopped") return "muted";
  return "amber";
}

function localRanksValue(value: MlxRingLocalRanks): string {
  return value === "all" ? "all" : String(value);
}

/**
 * Settings → Model library → Engine: one ring group of Orvlet Engine processes
 * (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md, "Ring groups in Settings").
 * Setup is explicit; nothing starts on open. The pairing secret is never shown.
 */
export function EngineMlxRingCard() {
  const ring = useMlxRingGroup();
  const state = ring.state;
  const [groupPath, setGroupPath] = useState("");
  const [secretPath, setSecretPath] = useState("");
  const [modelPath, setModelPath] = useState("");
  const [creating, setCreating] = useState(false);
  const [groupID, setGroupID] = useState("");
  const [endpoints, setEndpoints] = useState("");
  const [loopback, setLoopback] = useState(false);
  const [prompt, setPrompt] = useState("Name the three primary colors in one short sentence.");
  const settings = state?.settings;

  // The fields follow Main's saved paths whenever they change there.
  useEffect(() => {
    setGroupPath(settings?.groupFilePath ?? "");
    setSecretPath(settings?.pskFilePath ?? "");
    setModelPath(settings?.modelDirectory ?? "");
  }, [settings?.groupFilePath, settings?.pskFilePath, settings?.modelDirectory]);

  if (!ring.supported) {
    return (
      <SettingsGroupCard>
        <p className="px-4 py-3 text-ui-sm text-foreground-subtle" data-testid="engine-mlx-ring-unsupported">
          Ring groups are available in the Orvlet desktop app on a Mac.
        </p>
      </SettingsGroupCard>
    );
  }
  if (!state) {
    return (
      <SettingsGroupCard>
        <p className="px-4 py-3 text-ui-sm text-foreground-subtle">Reading the ring group…</p>
      </SettingsGroupCard>
    );
  }

  const running = state.run?.active === true;
  const busy = ring.busy;
  const warn = (text: string | undefined) => {
    if (text) toast(text, { variant: "warning" });
  };
  const configure = async (fields: { groupFilePath?: string | null; pskFilePath?: string | null; modelDirectory?: string | null; localRanks?: MlxRingLocalRanks }) => {
    const result = await ring.run({ type: "configure", ...fields });
    if (!result) warn("Orvlet could not save the ring group settings.");
    else if (!result.ok) warn(result.message);
  };
  const saveFields = () =>
    configure({
      groupFilePath: groupPath.trim() || null,
      pskFilePath: secretPath.trim() || null,
      modelDirectory: modelPath.trim() || null,
    });
  const choose = async (field: "groupFilePath" | "pskFilePath" | "modelDirectory") => {
    const picked = field === "modelDirectory" ? await ring.selectDirectory?.() : await ring.selectFile?.();
    if (picked) await configure({ [field]: picked });
  };
  const createGroup = async () => {
    const result = await ring.run({ type: "createGroup", groupID, endpoints, allowLoopback: loopback });
    if (!result) warn("Orvlet could not create the group file.");
    else if (!result.ok) warn(result.message);
    else setCreating(false);
  };
  const command = async (type: "start" | "stop") => {
    const result = await ring.run({ type });
    if (!result) warn(type === "start" ? "Orvlet could not start the ring group." : "Orvlet could not stop the ring group.");
    else if (!result.ok) warn(result.message);
  };
  const sendTest = async () => {
    const result = await ring.run({ type: "testRequest", prompt, maxTokens: 64 });
    if (!result) warn("Orvlet could not send the test request.");
    else if (!result.ok) warn(result.message);
  };

  const group = state.group;
  const linkWarnings = state.linkWarnings ?? (group && group.backend !== "jaccl" ? mlxRingLinkWarnings(group.ranks) : []);
  const rankChoices: { value: string; label: string }[] = [
    ...(group ? group.ranks.map((rank) => ({ value: String(rank.rank), label: `Rank ${rank.rank}${rank.rank === 0 ? " (serves the API)" : ""}` })) : [{ value: "0", label: "Rank 0 (serves the API)" }]),
    ...(group?.allLoopback ? [{ value: "all", label: "All ranks on this Mac" }] : []),
  ];
  const test = state.lastTest;

  return (
    <SettingsGroupCard>
      <section className="space-y-3 px-4 py-3" data-testid="engine-mlx-ring">
        <div>
          <h3 className="text-ui-base font-medium text-foreground">Ring group</h3>
          <p className="mt-1 text-ui-sm text-foreground-subtle">
            Split one Qwen3 model&apos;s layers across Orvlet Engine processes on Macs you connect yourself, such as a
            Thunderbolt Bridge, over an authenticated ring or an explicit JACCL RDMA link. Each Mac runs its own rank
            with the same group file, pairing secret and model. Nothing starts until you press Start, and nothing falls
            back to this Mac alone.
          </p>
        </div>
        {!state.available ? (
          <p className="text-ui-sm text-foreground-subtle">This build has no Orvlet Engine.</p>
        ) : null}

        <div className="space-y-1">
          <label className="text-ui-sm font-medium text-foreground" htmlFor="mlx-ring-group-path">Group file</label>
          <div className="flex gap-2">
            <Input id="mlx-ring-group-path" data-testid="mlx-ring-group-path" value={groupPath} disabled={busy || running}
              placeholder="/path/to/group.json" onChange={(event) => setGroupPath(event.target.value)} />
            <Button type="button" variant="outline" size="sm" disabled={busy || running || !ring.selectFile} onClick={() => void choose("groupFilePath")}>
              <FolderOpenIcon aria-hidden="true" />
              Choose…
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={busy || running} data-testid="mlx-ring-group-new" onClick={() => setCreating(!creating)}>
              New…
            </Button>
          </div>
          {group ? (
            <>
              <p className="text-ui-sm text-foreground-subtle" data-testid="mlx-ring-group-summary">
                {group.groupID} · {group.size} ranks:{" "}
                {group.ranks.map((rank) => `${rank.rank} → ${rank.host}:${rank.port}`).join(", ")}
                {group.allLoopback ? " · loopback (one Mac)" : ""}
                {group.backend === "jaccl" ? " · JACCL RDMA" : ""}
              </p>
              <p className="text-ui-sm text-foreground-subtle" data-testid="mlx-ring-plan-preview">
                {describeMlxRingPlanPreview({ backend: group.backend, size: group.size })}
              </p>
              {group.backend === "jaccl" && group.jacclDevicesFile ? (
                <p className="text-ui-sm text-foreground-subtle" data-testid="mlx-ring-jaccl-files">
                  JACCL devices: {group.jacclDevicesFile} · coordinator {group.jacclCoordinator}
                </p>
              ) : null}
            </>
          ) : state.groupProblem ? (
            <p className="text-ui-sm text-destructive" role="alert" data-testid="mlx-ring-group-problem">{state.groupProblem}</p>
          ) : null}
          {group && linkWarnings.length > 0 ? (
            <ul className="list-disc pl-5 text-ui-sm text-warning" data-testid="mlx-ring-link-warnings">
              {linkWarnings.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>
          ) : null}
        </div>

        {creating ? (
          <div className="space-y-2 rounded-lg border border-border px-3 py-2" data-testid="mlx-ring-group-form">
            <label className="text-ui-sm text-foreground" htmlFor="mlx-ring-new-id">Group ID</label>
            <Input id="mlx-ring-new-id" data-testid="mlx-ring-new-id" value={groupID} placeholder="studio-pair" onChange={(event) => setGroupID(event.target.value)} />
            <label className="text-ui-sm text-foreground" htmlFor="mlx-ring-new-endpoints">One rank per line, in rank order (IPv4 address:port)</label>
            <Textarea id="mlx-ring-new-endpoints" data-testid="mlx-ring-new-endpoints" value={endpoints}
              placeholder={"169.254.10.1:47101\n169.254.10.2:47101"} onChange={(event) => setEndpoints(event.target.value)} />
            <label className="flex items-center gap-2 text-ui-sm text-foreground">
              <Checkbox checked={loopback} data-testid="mlx-ring-new-loopback" onCheckedChange={(value) => setLoopback(value === true)} />
              Allow 127.0.0.1 ranks (separate processes on this Mac)
            </label>
            <Button type="button" size="sm" disabled={busy} data-testid="mlx-ring-new-create" onClick={() => void createGroup()}>
              Create group file
            </Button>
          </div>
        ) : null}

        <div className="space-y-1">
          <label className="text-ui-sm font-medium text-foreground" htmlFor="mlx-ring-secret-path">Pairing secret file</label>
          <div className="flex gap-2">
            <Input id="mlx-ring-secret-path" data-testid="mlx-ring-secret-path" value={secretPath} disabled={busy || running}
              placeholder="/path/to/pairing.hex" onChange={(event) => setSecretPath(event.target.value)} />
            <Button type="button" variant="outline" size="sm" disabled={busy || running || !ring.selectFile} onClick={() => void choose("pskFilePath")}>
              <FolderOpenIcon aria-hidden="true" />
              Choose…
            </Button>
          </div>
          <p className="text-ui-sm text-foreground-subtle" data-testid="mlx-ring-secret-status">
            {state.secret
              ? state.secret.valid
                ? "Owner-only file (0600) with a 32-byte key. Its content is never shown or sent anywhere."
                : state.secret.problem
              : "Create it once with openssl rand -hex 32 > pairing.hex, chmod 600, and copy the same file to every Mac."}
          </p>
        </div>

        <div className="space-y-1">
          <label className="text-ui-sm font-medium text-foreground" htmlFor="mlx-ring-model-path">Model folder</label>
          <div className="flex gap-2">
            <Input id="mlx-ring-model-path" data-testid="mlx-ring-model-path" value={modelPath} disabled={busy || running}
              placeholder="/path/to/mlx-community--Qwen3-0.6B-bf16" onChange={(event) => setModelPath(event.target.value)} />
            <Button type="button" variant="outline" size="sm" disabled={busy || running || !ring.selectDirectory} onClick={() => void choose("modelDirectory")}>
              <FolderOpenIcon aria-hidden="true" />
              Choose…
            </Button>
          </div>
          {state.model ? (
            <p className={`text-ui-sm ${state.model.problem ? "text-destructive" : "text-foreground-subtle"}`} data-testid="mlx-ring-model-status">
              {state.model.problem ?? `${state.model.name}: Qwen3 dense, MLX safetensors.`}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ui-sm font-medium text-foreground">This Mac runs</span>
          <Select value={localRanksValue(state.settings.localRanks)} disabled={busy || running}
            onValueChange={(value) => void configure({ localRanks: value === "all" ? "all" : Number(value) })}>
            <SelectTrigger size="sm" className="min-w-40 justify-between" aria-label="This Mac runs" data-testid="mlx-ring-rank-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {rankChoices.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button type="button" variant="outline" size="sm" disabled={busy || running} data-testid="mlx-ring-save" onClick={() => void saveFields()}>
            Save paths
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {running ? (
            <Button type="button" variant="outline" size="sm" disabled={busy} data-testid="mlx-ring-stop" onClick={() => void command("stop")}>
              <SquareIcon aria-hidden="true" />
              Stop
            </Button>
          ) : (
            <Button type="button" size="sm" disabled={busy || !state.canStart} data-testid="mlx-ring-start" onClick={() => void command("start")}>
              {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
              Start
            </Button>
          )}
          {!running && state.startProblem ? (
            <span className="text-ui-sm text-foreground-subtle" data-testid="mlx-ring-start-problem">{state.startProblem}</span>
          ) : null}
        </div>

        {state.run ? <RunStatus run={state.run} /> : null}

        {state.run?.endpoint ? (
          <div className="space-y-2 rounded-lg border border-border px-3 py-2">
            <p className="break-all text-ui-sm text-foreground" data-testid="mlx-ring-endpoint">
              Rank 0 serves <span className="font-mono">{state.run.endpoint.baseUrl}</span> as{" "}
              <span className="font-mono">{state.run.endpoint.model}</span> (loopback only, this run&apos;s key stays in Orvlet).
            </p>
            <div className="flex gap-2">
              <Input aria-label="Test prompt" data-testid="mlx-ring-test-prompt" value={prompt} disabled={busy} onChange={(event) => setPrompt(event.target.value)} />
              <Button type="button" variant="outline" size="sm" disabled={busy || !prompt.trim()} data-testid="mlx-ring-test-send" onClick={() => void sendTest()}>
                {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <SendIcon aria-hidden="true" />}
                Send test request
              </Button>
            </div>
          </div>
        ) : null}
        {test ? <TestResult test={test} /> : null}
      </section>
    </SettingsGroupCard>
  );
}

function RunStatus({ run }: { run: NonNullable<MlxRingState["run"]> }) {
  return (
    <ul className="space-y-1" data-testid="mlx-ring-ranks" aria-label="Ranks on this Mac">
      {run.ranks.map((status) => (
        <li key={status.rank} className="flex flex-wrap items-start gap-2 text-ui-sm" data-testid="mlx-ring-rank"
          data-rank={status.rank} data-state={status.state} data-code={status.code ?? ""}>
          <span className="mt-1.5"><StatusDot tone={rankTone(status)} spinning={["starting", "joined", "loaded"].includes(status.state)} /></span>
          <span className="font-medium text-foreground">Rank {status.rank}</span>
          {status.layers ? <span className="text-foreground-subtle">layers {status.layers}</span> : null}
          <span className="text-foreground" data-testid="mlx-ring-rank-state">{mlxRingRankLabel(status)}</span>
          {status.state === "failed" && status.message ? (
            <span className="basis-full break-words pl-5 text-foreground-subtle" data-testid="mlx-ring-rank-message">{status.message}</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function TestResult({ test }: { test: NonNullable<MlxRingState["lastTest"]> }) {
  if (!test.ok) {
    return (
      <p className="text-ui-sm text-destructive" role="alert" data-testid="mlx-ring-test-result" data-ok="false">
        The test request failed{test.code ? ` (${test.code})` : ""}: {test.error}
      </p>
    );
  }
  const distributed = test.distributed;
  return (
    <div className="space-y-1 rounded-lg border border-border px-3 py-2" data-testid="mlx-ring-test-result" data-ok="true">
      <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground" data-testid="mlx-ring-test-text">{test.text}</p>
      {distributed ? (
        <p className="text-ui-xs text-foreground-subtle" data-testid="mlx-ring-test-distributed">
          Served by {distributed.size} ranks over the {distributed.backend} ({distributed.sampling}, turn {distributed.turn},{" "}
          {distributed.decodeTokensPerSecond.toFixed(1)} tokens/s):{" "}
          {distributed.ranks.map((rank) => `rank ${rank.rank} layers ${rank.firstLayer}–${rank.endLayerExclusive}, ${rank.stepsServed} steps`).join("; ")}.
        </p>
      ) : (
        <p className="text-ui-xs text-destructive">The answer did not say which ranks served it.</p>
      )}
    </div>
  );
}
