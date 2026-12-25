// Agent-native CLI generation (specs/app-cli-generation.md): the form where the user describes a
// local app's commands and sees exactly what Orvlet will write — the CLI wrapper and the skill —
// before anything is written. Presentational: the page wires preview/generate to the Host's
// AppCliGeneratorService.
import { useState } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";

export interface AppCliActionDraft {
  name: string;
  description: string;
  command: string;
  needsApproval: boolean;
}

export interface AppCliPlanDraft {
  appName: string;
  bundleId: string;
  actions: AppCliActionDraft[];
}

export interface AppCliPanelProps {
  busy?: boolean;
  /** Exactly the files the service will write, from the last preview. */
  preview?: Array<{ path: string; content: string }>;
  error?: string | null;
  onPreview: (plan: AppCliPlanDraft) => void;
  onGenerate: (plan: AppCliPlanDraft) => void;
}

const EMPTY_ACTION: AppCliActionDraft = { name: "", description: "", command: "", needsApproval: false };

export function AppCliPanel({ busy, preview, error, onPreview, onGenerate }: AppCliPanelProps) {
  const { intl } = useOrvletIntl();
  const [appName, setAppName] = useState("");
  const [bundleId, setBundleId] = useState("");
  const [actions, setActions] = useState<AppCliActionDraft[]>([{ ...EMPTY_ACTION }]);

  const plan: AppCliPlanDraft = { appName: appName.trim(), bundleId: bundleId.trim(), actions };
  const nameOk = (name: string) => /^[a-z0-9][a-z0-9-]*$/u.test(name);
  const names = actions.map((action) => action.name.trim()).filter(Boolean);
  const valid =
    plan.appName.length > 0 &&
    actions.length > 0 &&
    actions.every((action) => nameOk(action.name.trim()) && action.command.trim().length > 0) &&
    new Set(names).size === names.length;

  const update = (index: number, patch: Partial<AppCliActionDraft>) =>
    setActions((current) => current.map((action, position) => (position === index ? { ...action, ...patch } : action)));

  return (
    <section className="flex w-full flex-col gap-3" data-testid="app-cli-panel" aria-label={intl.formatMessage({ id: "appCli.title" })}>
      <h2 className="text-ui-lg font-semibold text-foreground" data-testid="app-cli-title">
        {intl.formatMessage({ id: "appCli.title" })}
      </h2>
      <p className="text-ui-base leading-5 text-foreground" data-testid="app-cli-intro">
        {intl.formatMessage({ id: "appCli.intro" })}
      </p>
      <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "appCli.bundleId" })}
        <Input
          data-testid="app-cli-bundle-id"
          value={bundleId}
          placeholder={intl.formatMessage({ id: "appCli.bundleId.placeholder" })}
          onChange={(event) => setBundleId(event.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "appCli.appName" })}
        <Input
          data-testid="app-cli-app-name"
          value={appName}
          placeholder={intl.formatMessage({ id: "appCli.appName.placeholder" })}
          onChange={(event) => setAppName(event.target.value)}
        />
      </label>
      <ul className="divide-y divide-border border-y border-border" data-testid="app-cli-actions">
        {actions.map((action, index) => (
          <li key={index} className="space-y-2 py-3" data-testid="app-cli-action">
            <div className="space-y-1">
              <span className="text-ui-xs text-foreground-subtle">{intl.formatMessage({ id: "appCli.action.name" })}</span>
              <div className="flex gap-2">
                <Input
                  data-testid="app-cli-action-name"
                  aria-label={intl.formatMessage({ id: "appCli.action.name" })}
                  value={action.name}
                  placeholder={intl.formatMessage({ id: "appCli.action.name.placeholder" })}
                  onChange={(event) => update(index, { name: event.target.value })}
                />
                <Button
                  data-testid="app-cli-action-remove"
                  variant="outline"
                  aria-label={intl.formatMessage({ id: "appCli.action.remove" }, { name: action.name || String(index + 1) })}
                  onClick={() => setActions((current) => current.filter((_, position) => position !== index))}
                >
                  ×
                </Button>
              </div>
            </div>
            <div className="space-y-1">
              <span className="text-ui-xs text-foreground-subtle">{intl.formatMessage({ id: "appCli.action.description" })}</span>
              <Input
                data-testid="app-cli-action-description"
                aria-label={intl.formatMessage({ id: "appCli.action.description" })}
                value={action.description}
                onChange={(event) => update(index, { description: event.target.value })}
              />
            </div>
            <div className="space-y-1">
              <span className="text-ui-xs text-foreground-subtle">{intl.formatMessage({ id: "appCli.action.command" })}</span>
              <Textarea
                data-testid="app-cli-action-command"
                aria-label={intl.formatMessage({ id: "appCli.action.command" })}
                value={action.command}
                placeholder={intl.formatMessage({ id: "appCli.action.command.placeholder" })}
                onChange={(event) => update(index, { command: event.target.value })}
              />
            </div>
            <label className="mt-1 flex items-center gap-2 text-ui-sm text-foreground-subtle">
              <input
                type="checkbox"
                data-testid="app-cli-action-approval"
                checked={action.needsApproval}
                onChange={(event) => update(index, { needsApproval: event.target.checked })}
              />
              {intl.formatMessage({ id: "appCli.action.needsApproval" })}
            </label>
          </li>
        ))}
      </ul>
      <div className="flex gap-2">
        <Button data-testid="app-cli-add-action" variant="outline" onClick={() => setActions((current) => [...current, { ...EMPTY_ACTION }])}>
          {intl.formatMessage({ id: "appCli.action.add" })}
        </Button>
        <Button data-testid="app-cli-preview" variant="outline" disabled={busy || !valid} onClick={() => onPreview(plan)}>
          {intl.formatMessage({ id: "appCli.preview" })}
        </Button>
        <Button data-testid="app-cli-generate" disabled={busy || !valid} onClick={() => onGenerate(plan)}>
          {intl.formatMessage({ id: "appCli.generate" })}
        </Button>
      </div>
      {!valid && actions.length > 0 && appName.trim() === "" ? (
        <p className="text-ui-sm leading-5 text-foreground-subtle" data-testid="app-cli-empty">
          {intl.formatMessage({ id: "appCli.empty" })}
        </p>
      ) : null}
      {error ? (
        <p className="text-ui-sm leading-5 text-destructive" data-testid="app-cli-error">
          {error}
        </p>
      ) : null}
      {preview && preview.length > 0 ? (
        <div className="flex flex-col gap-2" data-testid="app-cli-preview-files">
          {preview.map((file) => (
            <div key={file.path} className="rounded-lg bg-muted p-2" data-testid="app-cli-preview-file" data-file-path={file.path}>
              <p className="font-mono text-ui-sm text-foreground" data-testid="app-cli-preview-path">
                {file.path}
              </p>
              <pre className="mt-1 max-h-64 overflow-auto font-mono text-ui-sm leading-5 text-foreground-subtle" data-testid="app-cli-preview-content">
                {file.content}
              </pre>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
