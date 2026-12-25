// Transitive pairing code broker tab for LinkSeveralEnvironmentsDialog (specs/peer-environments.md).
import { useState } from "react";
import { Check, Copy } from "lucide-react";
import {
  LINK_ACCESS_MODES,
  type ClientTransitivePairingResult,
  type LinkAccessMode,
  type PeerEnvironmentView,
} from "@orvlet/shared/peer-environments";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const LINK_ACCESS_LABELS: Record<LinkAccessMode, string> = {
  full: "Full: can change any thread",
  limited: "Limited: only threads the link started",
  read: "Read only",
};

export interface TransitivePairingBrokerPanelProps {
  fullPeers: readonly PeerEnvironmentView[];
  brokerId: string;
  onBrokerIdChange: (id: string) => void;
  purpose: "peer-link" | "client";
  onPurposeChange: (purpose: "peer-link" | "client") => void;
  access: LinkAccessMode;
  onAccessChange: (access: LinkAccessMode) => void;
  targetLabel: string;
  onTargetLabelChange: (label: string) => void;
  busy: boolean;
  result: ClientTransitivePairingResult | null;
}

export function TransitivePairingBrokerPanel({
  fullPeers,
  brokerId,
  onBrokerIdChange,
  purpose,
  onPurposeChange,
  access,
  onAccessChange,
  targetLabel,
  onTargetLabelChange,
  busy,
  result,
}: TransitivePairingBrokerPanelProps) {
  const [copiedCode, setCopiedCode] = useState(false);

  if (fullPeers.length === 0) {
    return (
      <div className="space-y-3" data-testid="link-several-transitive-panel">
        <p className="rounded-lg border border-border bg-surface px-3 py-2.5 text-ui-sm text-foreground-subtle" data-testid="transitive-no-full-peers">
          No connected full-access peer links are available. Transitive brokering requires an active full-access link.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="link-several-transitive-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-sm font-medium text-foreground">Broker via peer</span>
        <Select value={brokerId} onValueChange={onBrokerIdChange} disabled={busy}>
          <SelectTrigger size="default" aria-label="Broker peer" className="w-60 justify-between" data-testid="transitive-broker-select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {fullPeers.map((peer) => (
              <SelectItem key={peer.id} value={peer.id}>
                {peer.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-sm font-medium text-foreground">Code purpose</span>
        <SegmentedControl
          label="Broker purpose"
          value={purpose}
          onValueChange={onPurposeChange}
          options={[
            { value: "peer-link", label: "Peer link" },
            { value: "client", label: "Direct client" },
          ]}
        />
      </div>

      {purpose === "peer-link" ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-ui-sm font-medium text-foreground">Attenuated ceiling</span>
          <Select value={access} onValueChange={(value) => onAccessChange(value as LinkAccessMode)} disabled={busy}>
            <SelectTrigger size="default" aria-label="Transitive link access" className="w-60 justify-between" data-testid="transitive-access-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LINK_ACCESS_MODES.map((option) => (
                <SelectItem key={option} value={option}>
                  {LINK_ACCESS_LABELS[option]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}

      <Input
        aria-label="Target label"
        placeholder="Target machine or client label (optional)"
        value={targetLabel}
        disabled={busy}
        data-testid="transitive-target-label"
        onChange={(event) => onTargetLabelChange(event.target.value)}
      />

      {result ? (
        result.ok ? (
          <div className="space-y-1.5 rounded-lg border border-border bg-card p-3" data-testid="transitive-broker-result">
            <div className="flex items-center justify-between gap-2">
              <span className="text-ui-sm font-medium text-foreground">Single-use code (3 min)</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  void navigator.clipboard?.writeText(result.code);
                  setCopiedCode(true);
                }}
              >
                {copiedCode ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                {copiedCode ? "Copied" : "Copy"}
              </Button>
            </div>
            <div className="font-mono text-ui-lg font-medium text-foreground" data-testid="transitive-broker-code">
              {result.code.slice(0, 4)}-{result.code.slice(4)}
            </div>
            <div className="text-ui-xs text-foreground-subtle">
              Scopes: {result.scopes.join(", ")}
            </div>
          </div>
        ) : (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="transitive-broker-error">
            {result.error}
          </p>
        )
      ) : null}
    </div>
  );
}
