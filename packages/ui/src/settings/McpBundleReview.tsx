import type { ReactNode } from "react";
import { FileIcon, FolderIcon, PlusIcon, XIcon } from "lucide-react";
import type { McpBundleInspection, McpBundleUserConfigField } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import {
  describeMcpBundleRuntime,
  describeMcpBundleSignature,
  describeMcpBundleSignerChange,
  formatBytes,
  type McpBundleFormState,
} from "@/lib/mcpBundlePresentation.js";
import { StatusDot } from "@/settings/StatusDot.js";

/**
 * What an MCP bundle contains and the settings form generated from its user_config
 * (specs/mcp-bundles.md). Sensitive values are masked and go to the system credential store.
 */
export function McpBundleReview({
  inspection,
  form,
  errors,
  onChange,
}: {
  inspection: McpBundleInspection;
  form: McpBundleFormState;
  errors: Record<string, string>;
  onChange: (next: McpBundleFormState) => void;
}) {
  const manifest = inspection.manifest;
  const signature = describeMcpBundleSignature(inspection.signature);
  const signerChange = describeMcpBundleSignerChange(inspection);
  return (
    <div className="space-y-4" data-testid="mcp-bundle-review">
      <div className="space-y-1">
        <div className="flex flex-wrap items-baseline gap-2">
          <span className="text-ui-lg font-medium text-foreground">{manifest.displayName ?? manifest.name}</span>
          <span className="text-ui-sm text-foreground-subtle">
            {inspection.existing ? `Update ${inspection.existing.version} → ${manifest.version}` : `Version ${manifest.version}`}
          </span>
        </div>
        <p className="text-ui-sm text-foreground-subtle">
          By {manifest.author.name}
          {manifest.license ? ` · ${manifest.license} license` : ""} · MCP server “{inspection.serverName}”
        </p>
        <p className="text-ui-base text-foreground">{manifest.description}</p>
      </div>
      {signerChange ? (
        <p role="alert" className="text-ui-base leading-6 text-warning" data-testid="mcp-bundle-signer-changed">
          {signerChange}
        </p>
      ) : null}

      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-ui-sm">
        <dt className="text-foreground-subtle">Signature</dt>
        <dd className="text-foreground" data-testid="mcp-bundle-signature">
          <span className="inline-flex items-center gap-2">
            <StatusDot tone={signature.tone} />
            {signature.label}
          </span>
          <span className="block text-foreground-subtle">{signature.detail}</span>
        </dd>
        <dt className="text-foreground-subtle">Runtime</dt>
        <dd className="text-foreground" data-testid="mcp-bundle-runtime">
          {describeMcpBundleRuntime(inspection.compatibility)}
        </dd>
        <dt className="text-foreground-subtle">Platforms</dt>
        <dd className="text-foreground">
          {inspection.compatibility.platform.declared?.join(", ") ?? "Any"} (this computer:{" "}
          {inspection.compatibility.platform.current})
        </dd>
        <dt className="text-foreground-subtle">Server</dt>
        <dd className="text-foreground">
          {manifest.serverType} · <span className="font-mono">{manifest.entryPoint}</span>
        </dd>
        <dt className="text-foreground-subtle">Package</dt>
        <dd className="text-foreground">
          {inspection.archive.fileCount} files, {formatBytes(inspection.archive.unpackedBytes)} ·{" "}
          {inspection.source.kind === "url" ? inspection.source.url : inspection.source.fileName}
        </dd>
      </dl>

      <div className="grid gap-3 sm:grid-cols-2">
        <CapabilityList
          title="Tools"
          items={manifest.tools}
          generated={manifest.toolsGenerated}
          testId="mcp-bundle-tools"
        />
        <CapabilityList title="Prompts" items={manifest.prompts} generated={manifest.promptsGenerated} />
      </div>

      {[...inspection.blockers, ...inspection.compatibility.notes, ...inspection.warnings].length > 0 ? (
        <ul className="space-y-1 text-ui-sm" data-testid="mcp-bundle-notices">
          {inspection.blockers.map((blocker) => (
            <li key={blocker} className="text-destructive">
              {blocker}
            </li>
          ))}
          {[...inspection.compatibility.notes, ...inspection.warnings].map((note) => (
            <li key={note} className="text-foreground-subtle">
              {note}
            </li>
          ))}
        </ul>
      ) : null}

      {inspection.installable && inspection.userConfig.length > 0 ? (
        <div className="space-y-3 border-t border-border pt-3" data-testid="mcp-bundle-settings">
          <p className="text-ui-base font-medium text-foreground">Settings</p>
          {inspection.userConfig.map((field) => (
            <FieldRow
              key={field.key}
              field={field}
              form={form}
              error={errors[field.key]}
              storedSecret={inspection.existing?.secretKeys.includes(field.key) === true}
              onChange={onChange}
            />
          ))}
          <p className="text-ui-sm text-foreground-subtle">
            Masked values are stored in the system credential store, not in settings files.
          </p>
        </div>
      ) : null}
    </div>
  );
}

function CapabilityList({
  title,
  items,
  generated,
  testId,
}: {
  title: string;
  items: { name: string; description?: string }[];
  generated: boolean;
  testId?: string;
}) {
  return (
    <div className="rounded-lg border border-border p-3" data-testid={testId}>
      <p className="text-ui-sm font-medium text-foreground">{title}</p>
      {items.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">{generated ? "Listed when the server starts." : "None declared."}</p>
      ) : (
        <ul className="mt-1 space-y-1">
          {items.slice(0, 30).map((item) => (
            <li key={item.name} className="text-ui-sm">
              <span className="font-mono text-foreground">{item.name}</span>
              {item.description ? <span className="text-foreground-subtle"> — {item.description}</span> : null}
            </li>
          ))}
        </ul>
      )}
      {generated && items.length > 0 ? (
        <p className="mt-1 text-ui-xs text-foreground-subtle">The server may add more at runtime.</p>
      ) : null}
    </div>
  );
}

function FieldRow({
  field,
  form,
  error,
  storedSecret,
  onChange,
}: {
  field: McpBundleUserConfigField;
  form: McpBundleFormState;
  error?: string;
  storedSecret: boolean;
  onChange: (next: McpBundleFormState) => void;
}) {
  const platform = useOptionalPlatform();
  const id = `mcp-bundle-field-${field.key}`;
  const setValue = (value: McpBundleFormState["values"][string]) =>
    onChange({ ...form, values: { ...form.values, [field.key]: value } });
  const value = form.values[field.key];
  const pick = async () => {
    const path = field.type === "directory" ? await platform?.selectDirectory() : await platform?.selectFile();
    if (!path) return;
    if (field.multiple) {
      const list = Array.isArray(value) ? value : [];
      if (!list.includes(path)) setValue([...list, path]);
    } else {
      setValue(path);
    }
  };

  let control: ReactNode;
  if (field.sensitive) {
    control = (
      <Input
        id={id}
        type="password"
        autoComplete="off"
        data-testid={id}
        placeholder={storedSecret ? "Stored — leave empty to keep" : ""}
        value={form.secrets[field.key] ?? ""}
        onChange={(event) => onChange({ ...form, secrets: { ...form.secrets, [field.key]: event.target.value } })}
      />
    );
  } else if (field.type === "boolean") {
    control = (
      <Switch id={id} data-testid={id} checked={value === true} onCheckedChange={(checked) => setValue(checked)} />
    );
  } else if ((field.type === "file" || field.type === "directory") && field.multiple) {
    const list = Array.isArray(value) ? value : [];
    control = (
      <div className="space-y-1" data-testid={id}>
        {list.map((entry) => (
          <div key={entry} className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-foreground">{entry}</span>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${entry}`} onClick={() => setValue(list.filter((item) => item !== entry))}>
              <XIcon />
            </Button>
          </div>
        ))}
        <Button type="button" size="lg" variant="outline" onClick={() => void pick()}>
          <PlusIcon className="size-4" />
          {field.type === "directory" ? "Add folder…" : "Add file…"}
        </Button>
      </div>
    );
  } else {
    const isPath = field.type === "file" || field.type === "directory";
    control = (
      <div className="flex gap-2">
        <Input
          id={id}
          data-testid={id}
          inputMode={field.type === "number" ? "decimal" : undefined}
          value={typeof value === "string" || typeof value === "number" ? String(value) : ""}
          onChange={(event) => setValue(event.target.value)}
        />
        {isPath && platform ? (
          <Button type="button" size="lg" variant="outline" onClick={() => void pick()}>
            {field.type === "directory" ? <FolderIcon className="size-4" /> : <FileIcon className="size-4" />}
            Choose…
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-ui-sm font-medium text-foreground">
        {field.title}
        {field.required ? <span className="text-foreground-subtle"> (required)</span> : null}
      </label>
      {control}
      {field.description ? <p className="text-ui-xs text-foreground-subtle">{field.description}</p> : null}
      {field.type === "number" && (field.min !== undefined || field.max !== undefined) ? (
        <p className="text-ui-xs text-foreground-subtle">
          {field.min !== undefined ? `Minimum ${field.min}. ` : ""}
          {field.max !== undefined ? `Maximum ${field.max}.` : ""}
        </p>
      ) : null}
      {error ? <p className="text-ui-xs text-destructive">{error}</p> : null}
    </div>
  );
}
