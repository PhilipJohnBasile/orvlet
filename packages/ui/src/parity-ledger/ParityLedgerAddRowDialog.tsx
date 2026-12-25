// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Add Requirement Row modal dialog for Project Parity Ledger (specs/project-parity-ledger.md).
 */
import { useEffect, useState } from "react";
import { PlusIcon } from "lucide-react";
import {
  PARITY_STATUSES,
  type AppendParityVersionRequest,
  type ParityStatus,
} from "@orvlet/shared/parity-ledger";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";

export function AddParityRowDialog({
  open,
  onOpenChange,
  groups,
  busy,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: Readonly<Record<string, string>>;
  busy: boolean;
  onSubmit: (request: Omit<AppendParityVersionRequest, "workspace">) => Promise<unknown>;
}) {
  const defaultGroup = Object.keys(groups)[0] ?? "core";
  const [app, setApp] = useState("");
  const [group, setGroup] = useState(defaultGroup);
  const [feature, setFeature] = useState("");
  const [what, setWhat] = useState("");
  const [status, setStatus] = useState<ParityStatus>("Partial");
  const [size, setSize] = useState("M");
  const [evidence, setEvidence] = useState("");
  const [notes, setNotes] = useState("");
  const [ownerPrerequisite, setOwnerPrerequisite] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setError(null);
      setGroup(Object.keys(groups)[0] ?? "core");
    }
  }, [groups, open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!app.trim() || !feature.trim() || !what.trim()) {
      setError("App / stream, feature title, and acceptance criterion are required.");
      return;
    }
    try {
      await onSubmit({
        title: `Add ${feature.trim().slice(0, 64)}`,
        added: [
          {
            app: app.trim(),
            g: group,
            feature: feature.trim(),
            what: what.trim(),
            status,
            ...(size && size !== "none" ? { size } : {}),
            evidence: evidence.trim(),
            ...(notes.trim() ? { notes: notes.trim() } : {}),
            ...(status === "Blocked on owner" && ownerPrerequisite.trim()
              ? { ownerPrerequisite: ownerPrerequisite.trim() }
              : {}),
          },
        ],
      });
      setApp("");
      setFeature("");
      setWhat("");
      setEvidence("");
      setNotes("");
      setOwnerPrerequisite("");
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl" data-testid="parity-add-row-dialog">
        <DialogHeader>
          <DialogTitle>Add requirement row</DialogTitle>
          <DialogDescription>
            Appends a new immutable version with this requirement so prior snapshots stay reproducible.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
          {error ? (
            <div role="alert" className="text-ui-xs text-red-600 dark:text-red-400">
              {error}
            </div>
          ) : null}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="text-ui-xs font-medium text-foreground-subtle">App / product / stream</span>
              <Input value={app} onChange={(e) => setApp(e.target.value)} placeholder="Core Web App" data-testid="parity-add-app" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-ui-xs font-medium text-foreground-subtle">Group</span>
              <Select value={group} onValueChange={setGroup}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(groups).map(([k, label]) => (
                    <SelectItem key={k} value={k}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Feature title</span>
            <Input
              value={feature}
              onChange={(e) => setFeature(e.target.value)}
              placeholder="Offline-ready PDF export with deterministic checksum"
              data-testid="parity-add-feature"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Acceptance criterion (What it does)</span>
            <Textarea
              value={what}
              onChange={(e) => setWhat(e.target.value)}
              rows={2}
              placeholder="Observable behavior required to earn Have."
              data-testid="parity-add-what"
            />
          </label>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="text-ui-xs font-medium text-foreground-subtle">Initial status</span>
              <Select value={status} onValueChange={(v) => setStatus(v as ParityStatus)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {PARITY_STATUSES.map((st) => (
                    <SelectItem key={st} value={st}>{st}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-ui-xs font-medium text-foreground-subtle">Effort size</span>
              <Select value={size} onValueChange={setSize}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="S">S (days)</SelectItem>
                  <SelectItem value="M">M (1–2 weeks)</SelectItem>
                  <SelectItem value="L">L (larger)</SelectItem>
                  <SelectItem value="none">No estimate</SelectItem>
                </SelectContent>
              </Select>
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Initial evidence</span>
            <Textarea value={evidence} onChange={(e) => setEvidence(e.target.value)} rows={2} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Notes &amp; remaining gate</span>
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} placeholder="Remaining: ..." />
          </label>
          {status === "Blocked on owner" ? (
            <label className="flex flex-col gap-1">
              <span className="text-ui-xs font-medium text-foreground-subtle">Owner prerequisite</span>
              <Textarea value={ownerPrerequisite} onChange={(e) => setOwnerPrerequisite(e.target.value)} rows={2} placeholder="Exact step required from the owner..." />
            </label>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={busy} data-testid="parity-add-submit">
              <PlusIcon className="size-4" aria-hidden="true" />
              {busy ? "Appending…" : "Add row"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
