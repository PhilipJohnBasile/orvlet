// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Onboarding & project-creation studio when a workspace has no parity ledger yet
 * (specs/project-parity-ledger.md). Lets users create a fresh parity ledger from starter
 * templates or import an existing portable JSON bundle for any project or client.
 */
import { useState } from "react";
import { CheckIcon, ClipboardCheckIcon, FileJsonIcon, FolderPlusIcon, LayersIcon, ShieldCheckIcon, SparklesIcon } from "lucide-react";
import type { CreateParityLedgerRequest, ImportParityLedgerRequest, ParityTemplateId } from "@orvlet/shared/parity-ledger";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { PAGE_PROSE_CLASS, PageSection } from "@/components/ui/page-shell.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Textarea } from "@/components/ui/textarea.js";

interface TemplateCardOption {
  id: ParityTemplateId;
  title: string;
  summary: string;
  detail: string;
  icon: typeof LayersIcon;
}

const TEMPLATES: readonly TemplateCardOption[] = [
  {
    id: "competitive-parity",
    title: "Competitive feature parity",
    summary: "Track your product against reference apps with shared comparator mappings.",
    detail: "Pre-seeds 4 sample rows (Have, Partial, Missing, Blocked on owner) and 2 reference apps.",
    icon: LayersIcon,
  },
  {
    id: "client-delivery",
    title: "Client delivery & sign-off",
    summary: "Milestone acceptance gates, client owner prerequisites, and shareable HTML reports.",
    detail: "Pre-seeds 3 milestone deliverables ready to export for stakeholders.",
    icon: ClipboardCheckIcon,
  },
  {
    id: "release-readiness",
    title: "Release readiness audit",
    summary: "Functional, security, accessibility, and notarization gates before shipping.",
    detail: "Pre-seeds 4 verification gates with byte-pinned source audit support.",
    icon: ShieldCheckIcon,
  },
  {
    id: "blank",
    title: "Blank ledger",
    summary: "Start from a clean v1 baseline with your own custom groups and comparators.",
    detail: "Zero starter rows; ready for manual entry or incremental audits.",
    icon: SparklesIcon,
  },
];

export interface ParityLedgerEmptyStudioProps {
  defaultProjectName: string;
  busy: boolean;
  error: string | null;
  onCreate: (request: Omit<CreateParityLedgerRequest, "workspace">) => Promise<unknown>;
  onImport: (request: Omit<ImportParityLedgerRequest, "workspace">) => Promise<unknown>;
}

export function ParityLedgerEmptyStudio({
  defaultProjectName,
  busy,
  error,
  onCreate,
  onImport,
}: ParityLedgerEmptyStudioProps) {
  const [mode, setMode] = useState<"create" | "import">("create");
  const [projectName, setProjectName] = useState(defaultProjectName);
  const [subtitle, setSubtitle] = useState("Capability audit & source-verified parity ledger");
  const [description, setDescription] = useState(
    "Versioned capability assessments, remaining acceptance gates, and byte-pinned source verification.",
  );
  const [ownerLabel, setOwnerLabel] = useState("Project owner");
  const [ledgerDir, setLedgerDir] = useState(".orvlet/parity-ledger");
  const [templateId, setTemplateId] = useState<ParityTemplateId>("competitive-parity");
  const [bundleJson, setBundleJson] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!projectName.trim()) {
      setLocalError("Enter a project name to initialize the ledger.");
      return;
    }
    try {
      await onCreate({
        projectName: projectName.trim(),
        subtitle: subtitle.trim(),
        description: description.trim(),
        ownerLabel: ownerLabel.trim(),
        templateId,
        ledgerDir: ledgerDir.trim() || ".orvlet/parity-ledger",
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!bundleJson.trim()) {
      setLocalError("Paste a portable parity ledger JSON bundle to import.");
      return;
    }
    try {
      await onImport({
        projectName: projectName.trim() || undefined,
        subtitle: subtitle.trim() || undefined,
        bundleJson: bundleJson.trim(),
        ledgerDir: ledgerDir.trim() || ".orvlet/parity-ledger",
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-6" data-testid="parity-ledger-empty-studio">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className={cn(PAGE_PROSE_CLASS, "text-ui-base text-foreground-subtle")}>
          Create an append-only, source-verified parity ledger for this project or import an existing JSON bundle to export offline HTML reports.
        </p>
        <SegmentedControl
          value={mode}
          onValueChange={setMode}
          label="Ledger initialization mode"
          options={[
            { value: "create", label: "Create from template", testId: "parity-init-mode-create" },
            { value: "import", label: "Import JSON bundle", testId: "parity-init-mode-import" },
          ]}
        />
      </div>

      {localError || error ? (
        <div
          role="alert"
          className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-ui-sm text-destructive"
        >
          {localError || error}
        </div>
      ) : null}

      {mode === "create" ? (
        <form onSubmit={(e) => void handleCreateSubmit(e)} className="flex flex-col gap-6">
          <PageSection
            title="Choose a starter template"
            description="Every template supports append-only versioning, comparator bars, live disk SHA-256 audits, task handoff, and offline HTML export."
            dividers={false}
          >
            <fieldset className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              <legend className="sr-only">Choose a starter template</legend>
              {TEMPLATES.map((tpl) => {
                const Icon = tpl.icon;
                const selected = templateId === tpl.id;
                return (
                  <label
                    key={tpl.id}
                    data-testid={`parity-template-${tpl.id}`}
                    className={cn(
                      "flex cursor-pointer items-start gap-2.5 rounded-xl border p-3.5 text-left transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-ring",
                      selected
                        ? "border-brand bg-accent text-foreground"
                        : "border-card-border bg-card text-foreground hover:border-input-border-hover",
                    )}
                  >
                    <input
                      type="radio"
                      name="parity-starter-template"
                      className="sr-only"
                      checked={selected}
                      onChange={() => setTemplateId(tpl.id)}
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <Icon
                            className={cn(
                              "size-4 shrink-0",
                              selected ? "text-brand" : "text-foreground-subtle",
                            )}
                            aria-hidden="true"
                          />
                          <span className="truncate text-ui-base font-medium text-foreground">{tpl.title}</span>
                        </div>
                        <span className="shrink-0" aria-hidden="true">
                          {selected ? (
                            <span className="flex size-4 items-center justify-center rounded-full bg-brand text-primary-foreground">
                              <CheckIcon className="size-2.5 stroke-[3]" />
                            </span>
                          ) : (
                            <span className="block size-4 rounded-full border border-input-border bg-input" />
                          )}
                        </span>
                      </div>
                      <p className="text-ui-sm text-foreground-subtle">{tpl.summary}</p>
                      <p className="text-ui-sm text-foreground-subtlest">{tpl.detail}</p>
                    </div>
                  </label>
                );
              })}
            </fieldset>
          </PageSection>

          <PageSection
            title="Project details"
            description="Stored locally inside this workspace so it travels cleanly with Git or exports for external recipients."
            dividers={false}
          >
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-ui-base font-medium text-foreground">Project name</span>
                <Input
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  placeholder="Acme Platform Parity"
                  data-testid="parity-create-project-name"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-ui-base font-medium text-foreground">Subtitle</span>
                <Input
                  value={subtitle}
                  onChange={(e) => setSubtitle(e.target.value)}
                  placeholder="Capability audit & source-verified parity ledger"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-ui-base font-medium text-foreground">Owner role label</span>
                <Input
                  value={ownerLabel}
                  onChange={(e) => setOwnerLabel(e.target.value)}
                  placeholder="Project owner / Client stakeholder"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-ui-base font-medium text-foreground">Workspace folder (relative)</span>
                <Input
                  value={ledgerDir}
                  onChange={(e) => setLedgerDir(e.target.value)}
                  placeholder=".orvlet/parity-ledger"
                  className="font-mono"
                />
              </label>
              <label className="flex flex-col gap-1 md:col-span-2">
                <span className="text-ui-base font-medium text-foreground">Description</span>
                <Textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={2}
                  placeholder="Scope, audience, and acceptance rules for this ledger."
                />
              </label>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <Button type="submit" disabled={busy} data-testid="parity-create-submit">
                <FolderPlusIcon className="size-4" aria-hidden="true" />
                {busy ? "Creating ledger…" : "Create project parity ledger"}
              </Button>
            </div>
          </PageSection>
        </form>
      ) : (
        <form onSubmit={(e) => void handleImportSubmit(e)} className="flex flex-col gap-4">
          <PageSection
            title="Import portable JSON bundle"
            description="Paste JSON with baseRows (or data) and versions to clone an existing ledger into this workspace."
            dividers={false}
          >
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-ui-base font-medium text-foreground">Project name override (optional)</span>
                <Input
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  placeholder="Leave blank to keep bundle name"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-ui-base font-medium text-foreground">Workspace folder (relative)</span>
                <Input
                  value={ledgerDir}
                  onChange={(e) => setLedgerDir(e.target.value)}
                  placeholder=".orvlet/parity-ledger"
                  className="font-mono"
                />
              </label>
              <label className="flex flex-col gap-1 md:col-span-2">
                <span className="text-ui-base font-medium text-foreground">Bundle JSON</span>
                <Textarea
                  value={bundleJson}
                  onChange={(e) => setBundleJson(e.target.value)}
                  rows={8}
                  className="font-mono text-ui-sm"
                  placeholder='{"meta":{"projectName":"Client App"},"baseRows":[...],"versions":[{"id":"v1","date":"2026-12-01","title":"Baseline","notes":[],"changes":[]}]}'
                  data-testid="parity-import-json"
                />
              </label>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <Button type="submit" disabled={busy} data-testid="parity-import-submit">
                <FileJsonIcon className="size-4" aria-hidden="true" />
                {busy ? "Importing…" : "Import parity ledger"}
              </Button>
            </div>
          </PageSection>
        </form>
      )}
    </div>
  );
}
