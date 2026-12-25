// Forms of Settings → Local models → Memory leases (specs/unified-memory-lease-broker.md):
// a custom loopback engine, a Hold, and the broker's settings. Main validates every value again.
import { useState } from "react";
import type { MemoryLeaseRuntime, MemoryLeaseSettings } from "@orvlet/shared/memory-lease-broker";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import type { MemoryLeaseBrokerController } from "@/settings/local-models/useMemoryLeaseBroker.js";

const GIB = 1024 ** 3;
const RUNTIMES: ReadonlyArray<{ value: MemoryLeaseRuntime; label: string }> = [
  { value: "ollama", label: "Ollama" },
  { value: "lm-studio", label: "LM Studio" },
  { value: "llama.cpp", label: "llama.cpp server" },
  { value: "mlx-serve", label: "MLX server (Ollama API)" },
  { value: "openai-compatible", label: "Other (no unload)" },
];

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
      {label}
      {children}
    </label>
  );
}

export function MemoryLeaseCustomEnrollForm({ controller }: { controller: MemoryLeaseBrokerController }) {
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [runtime, setRuntime] = useState<MemoryLeaseRuntime>("ollama");
  const [startCommand, setStartCommand] = useState("");
  const submit = async () => {
    const argv = startCommand.trim() ? startCommand.trim().split(/\s+/u) : undefined;
    const ok = await controller.run((api) => api.enroll({ label: label.trim() || baseUrl.trim(), runtime, baseUrl: baseUrl.trim(), ...(argv ? { startCommand: argv } : {}) }));
    if (ok) {
      setLabel("");
      setBaseUrl("");
      setStartCommand("");
    }
  };
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="memory-leases-custom-enroll">
      <Field label="Name">
        <Input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="My server" className="w-36" />
      </Field>
      <Field label="Address on this Mac">
        <Input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="http://127.0.0.1:11434" className="w-56" aria-label="Engine address" />
      </Field>
      <Field label="Runtime">
        <Select value={runtime} onValueChange={(value) => setRuntime(value as MemoryLeaseRuntime)}>
          <SelectTrigger aria-label="Runtime" className="w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {RUNTIMES.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field label="Start command (optional)">
        <Input value={startCommand} onChange={(event) => setStartCommand(event.target.value)} placeholder="/usr/local/bin/ollama serve" className="w-56" />
      </Field>
      <Button variant="outline" size="sm" disabled={controller.busy || !baseUrl.trim()} onClick={() => void submit()} data-testid="memory-leases-enroll-custom">
        Enroll
      </Button>
    </div>
  );
}

export function MemoryLeaseHoldForm({ controller }: { controller: MemoryLeaseBrokerController }) {
  const [gigabytes, setGigabytes] = useState("8");
  const [minutes, setMinutes] = useState("30");
  const size = Number(gigabytes);
  const duration = Number(minutes);
  const valid = Number.isFinite(size) && size >= 0 && size <= 1024 && Number.isFinite(duration) && duration >= 1 && duration <= 1440;
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="memory-leases-hold-form">
      <Field label="Hold memory (GB)">
        <Input value={gigabytes} onChange={(event) => setGigabytes(event.target.value)} inputMode="decimal" className="w-24" aria-label="Hold size in gigabytes" />
      </Field>
      <Field label="For (minutes)">
        <Input value={minutes} onChange={(event) => setMinutes(event.target.value)} inputMode="numeric" className="w-24" aria-label="Hold duration in minutes" />
      </Field>
      <Button
        variant="outline"
        size="sm"
        disabled={controller.busy || !valid}
        data-testid="memory-leases-hold"
        onClick={() => void controller.run((api) => api.hold({ label: "Hold", sizeBytes: Math.round(size * GIB), timeoutMs: Math.round(duration * 60_000) }))}
      >
        Hold
      </Button>
      <span className="text-ui-sm text-foreground-subtle">Nothing drains a Hold; it ends on Release or after its time.</span>
    </div>
  );
}

export function MemoryLeaseSettingsForm({ controller, settings }: { controller: MemoryLeaseBrokerController; settings: MemoryLeaseSettings }) {
  const [headroom, setHeadroom] = useState(String(settings.headroomBytes / GIB));
  const [threshold, setThreshold] = useState(String(settings.unleasedThresholdBytes / GIB));
  const [pingPong, setPingPong] = useState(String(settings.pingPongWindowMs / 1000));
  const [grace, setGrace] = useState(String(settings.drainGraceMs / 1000));
  const [release, setRelease] = useState(String(settings.releaseTimeoutMs / 1000));
  const save = () =>
    void controller.run((api) =>
      api.updateSettings({
        headroomBytes: Math.round(Number(headroom) * GIB),
        unleasedThresholdBytes: Math.round(Number(threshold) * GIB),
        pingPongWindowMs: Math.round(Number(pingPong) * 1000),
        drainGraceMs: Math.round(Number(grace) * 1000),
        releaseTimeoutMs: Math.round(Number(release) * 1000),
      }),
    );
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="memory-leases-settings">
      <Field label="Headroom (GB)">
        <Input value={headroom} onChange={(event) => setHeadroom(event.target.value)} inputMode="decimal" className="w-24" />
      </Field>
      <Field label="Report unleased above (GB)">
        <Input value={threshold} onChange={(event) => setThreshold(event.target.value)} inputMode="decimal" className="w-24" />
      </Field>
      <Field label="No ping-pong window (s)">
        <Input value={pingPong} onChange={(event) => setPingPong(event.target.value)} inputMode="numeric" className="w-24" />
      </Field>
      <Field label="Drain grace (s)">
        <Input value={grace} onChange={(event) => setGrace(event.target.value)} inputMode="numeric" className="w-24" />
      </Field>
      <Field label="Release timeout (s)">
        <Input value={release} onChange={(event) => setRelease(event.target.value)} inputMode="numeric" className="w-24" />
      </Field>
      <Button variant="outline" size="sm" disabled={controller.busy} onClick={save} data-testid="memory-leases-settings-save">
        Save
      </Button>
    </div>
  );
}
