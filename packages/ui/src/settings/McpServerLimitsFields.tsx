import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { SettingsFormTextarea } from "./SettingsFormTextarea.js";
import { limitsFormError } from "./mcpServerLimitsForm.js";
import type { FormState } from "./mcpSettingsShared.js";

export function McpServerLimitsFields({ form, update }: { form: FormState; update: (patch: Partial<FormState>) => void }) {
  const error = limitsFormError(form);
  return <div className="space-y-3" data-testid="mcp-server-limits">
    <label className="flex items-center gap-2 text-ui-base">
      <Switch checked={form.optional === true} onCheckedChange={(optional) => update({ optional })} aria-label="Optional server" />
      Optional server
    </label>
    <p className="text-ui-sm text-foreground-subtle">Optional servers may connect after the first turn starts. Their tools retain the existing approval rules.</p>
    <label className="flex items-center gap-2 text-ui-base">
      <Switch checked={form.autoApproveReadOnly === true} onCheckedChange={(autoApproveReadOnly) => update({ autoApproveReadOnly })} aria-label="Run read-only tools without asking" data-testid="mcp-server-auto-approve-read-only" />
      Run read-only tools without asking
    </label>
    <p className="text-ui-sm text-foreground-subtle">Tools this server declares read-only run without a prompt. Every other tool, and any tool it does not declare read-only, still asks. Only turn this on for a server you trust to declare its tools honestly.</p>
    <label className="flex items-center gap-2 text-ui-base">
      <Switch checked={form.channelEnabled === true} onCheckedChange={(channelEnabled) => update({ channelEnabled })} aria-label="Accept channel events from this server" data-testid="mcp-server-channel-enabled" />
      Accept channel events from this server
    </label>
    <p className="text-ui-sm text-foreground-subtle">The server can push messages such as CI results or alerts into a running task. Only senders listed below are delivered; the text is treated as data from that sender, never as your instruction.</p>
    <label className="block space-y-1 text-ui-base">Allowed channel senders (one per line, or * for every sender)
      <SettingsFormTextarea rows={3} disabled={form.channelEnabled !== true} value={form.channelAllowedSenders ?? ""} onChange={(event) => update({ channelAllowedSenders: event.target.value })} aria-label="Allowed channel senders" data-testid="mcp-server-channel-senders" placeholder="alice@example.com" />
    </label>
    <label className="flex items-center gap-2 text-ui-base">
      <Switch checked={form.channelRelayApprovals === true} disabled={form.channelEnabled !== true} onCheckedChange={(channelRelayApprovals) => update({ channelRelayApprovals })} aria-label="Relay approval prompts to this server" data-testid="mcp-server-channel-relay" />
      Relay approval prompts to this server
    </label>
    <p className="text-ui-sm text-foreground-subtle">Lets someone on the server's chat answer ordinary tool approvals with allow or deny. The first answer wins. Special approvals such as sandbox escalation are never relayed. Only turn this on for a server whose senders you trust to approve actions on this computer.</p>
    <label className="block space-y-1 text-ui-base">Only expose these tools (one per line)
      <SettingsFormTextarea rows={3} value={form.enabledTools ?? ""} onChange={(event) => update({ enabledTools: event.target.value })} aria-label="Only expose these tools" data-testid="mcp-server-enabled-tools" placeholder="search" />
    </label>
    <label className="block space-y-1 text-ui-base">Never expose these tools (one per line)
      <SettingsFormTextarea rows={3} value={form.disabledTools ?? ""} onChange={(event) => update({ disabledTools: event.target.value })} aria-label="Never expose these tools" data-testid="mcp-server-disabled-tools" placeholder="delete_everything" />
    </label>
    <p className="text-ui-sm text-foreground-subtle">Use the server's own tool names. With an allow list only those tools reach the model; the deny list always wins. Tools that are hidden are counted in the server's status.</p>
    <label className="block space-y-1 text-ui-base">Startup timeout (milliseconds)
      <Input type="number" min={100} max={3600000} placeholder="Server timeout" value={form.startupTimeoutMs ?? ""} onChange={(event) => update({ startupTimeoutMs: event.target.value })} aria-label="Startup timeout (milliseconds)" data-testid="mcp-server-startup-timeout" />
    </label>
    <label className="block space-y-1 text-ui-base">Tool call timeout (milliseconds)
      <Input type="number" min={100} max={3600000} placeholder="Server timeout" value={form.toolTimeoutMs ?? ""} onChange={(event) => update({ toolTimeoutMs: event.target.value })} aria-label="Tool call timeout (milliseconds)" data-testid="mcp-server-tool-timeout" />
    </label>
    <label className="block space-y-1 text-ui-base">Startup grace (milliseconds)
      <Input type="number" min={0} max={60000} placeholder="3000" disabled={!form.optional} value={form.startupGraceMs ?? ""} onChange={(event) => update({ startupGraceMs: event.target.value })} aria-label="Startup grace (milliseconds)" />
    </label>
    <label className="block space-y-1 text-ui-base">Server output limit (tokens)
      <Input type="number" min={100} max={1000000} placeholder="No configured limit" value={form.maxOutputTokens ?? ""} onChange={(event) => update({ maxOutputTokens: event.target.value })} aria-label="Server output limit (tokens)" />
    </label>
    <label className="block space-y-1 text-ui-base">Per-tool output limits (JSON)
      <SettingsFormTextarea value={form.toolMaxOutputTokens ?? ""} onChange={(event) => update({ toolMaxOutputTokens: event.target.value })} aria-label="Per-tool output limits (JSON)" placeholder={'{"search": 2000}'} />
    </label>
    {error && <p role="alert" className="text-ui-sm text-destructive">{error}</p>}
  </div>;
}
