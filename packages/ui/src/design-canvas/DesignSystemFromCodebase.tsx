// "Create from codebase" (specs/design-mode.md, "Design systems (row 2893)"): reads the workspace's
// theme files, proposes tokens with the source of each, lets the user edit values, and publishes
// them through the ordinary design-system import and version code.
import { useState } from "react";
import type { IArtifactService } from "@orvlet/services";
import { extractDesignTokens, type DesignComponentCandidate, type ExtractedDesignToken } from "@orvlet/shared/design-system-extract";
import { isSafeTokenValue } from "@orvlet/shared/design-systems";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { DesignSystemSpecimen } from "./DesignSystemSpecimen.js";

type Scope = { taskId: string; workspacePath: string; workspaceIdentity?: string };

export function DesignSystemFromCodebase({
  artifactService,
  scope,
  onPublished,
}: {
  artifactService: IArtifactService;
  scope: Scope;
  onPublished: (systemId: string, makeDefault: boolean) => void;
}) {
  const [tokens, setTokens] = useState<ExtractedDesignToken[] | null>(null);
  const [components, setComponents] = useState<DesignComponentCandidate[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("Codebase design system");
  const [busy, setBusy] = useState(false);
  const [makeDefault, setMakeDefault] = useState(true);
  if (!artifactService.scanDesignSystemSources || !artifactService.publishCodebaseDesignSystem) return null;

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[design-systems] codebase system failed", cause);
      setError(message);
      toast(message, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const scan = () =>
    run(async () => {
      const scanned = await artifactService.scanDesignSystemSources!(scope);
      const extraction = extractDesignTokens(scanned.files, scanned.findings ?? []);
      setTokens(extraction.tokens);
      setComponents(extraction.components);
      setWarnings([...scanned.warnings, ...extraction.warnings]);
    });

  const invalid = (tokens ?? []).filter((token) => !isSafeTokenValue(token.value));
  const publish = () =>
    run(async () => {
      if (!tokens || tokens.length === 0) return;
      const result = await artifactService.publishCodebaseDesignSystem!({
        ...scope,
        name: name.trim() || "Codebase design system",
        tokens: tokens.map((token) => ({ name: token.name, value: token.value, source: token.source })),
        components: components.filter((component) => !/url\s*\(|@import/iu.test(component.css)).map((component) => ({ name: component.name, css: component.css })),
        default: makeDefault,
      });
      toast(`Published ${result.record.systemId}@${result.record.version} with ${Object.keys(result.record.tokens).length} tokens and ${components.length} component stylesheets.`);
      setTokens(null);
      setComponents([]);
      onPublished(result.record.systemId, makeDefault);
    });

  return (
    <div className="space-y-1" data-testid="design-system-codebase">
      <Button size="xs" variant="outline" disabled={busy} onClick={() => void scan()} data-testid="design-system-from-codebase">
        Create from codebase
      </Button>
      {error ? <p className="text-ui-xs text-destructive" data-testid="design-system-error">{error}</p> : null}
      {tokens ? (
        <div className="space-y-1 rounded border border-border p-1" data-testid="design-system-review">
          {warnings.length > 0 ? (
            <ul className="text-ui-xs text-foreground-subtle" data-testid="design-system-review-warnings">
              {warnings.slice(0, 6).map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}
          <DesignSystemSpecimen tokens={tokens} />
          <div className="max-h-56 overflow-auto">
            <table className="w-full text-ui-xs">
              <thead className="text-left text-foreground-subtle">
                <tr>
                  <th>Token</th>
                  <th>Value</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {tokens.map((token, index) => (
                  <tr key={token.name} data-testid="design-system-token-row" data-token={token.name}>
                    <td className="font-mono">{token.name}</td>
                    <td>
                      <span className="flex items-center gap-1">
                        {token.kind === "color" ? (
                          <span className="inline-block size-3 rounded-sm border border-border" style={{ background: token.value }} aria-hidden />
                        ) : null}
                        <input
                          aria-label={`Value of ${token.name}`}
                          className="w-40 rounded border border-border bg-background px-1 py-0.5 font-mono"
                          value={token.value}
                          onChange={(event) => setTokens(tokens.map((entry, at) => (at === index ? { ...entry, value: event.target.value } : entry)))}
                          data-testid="design-system-token-value"
                        />
                      </span>
                    </td>
                    <td className="font-mono text-foreground-subtle" data-testid="design-system-token-source">
                      {token.source.path}:{token.source.line}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {tokens.length === 0 ? <p className="p-1 text-foreground-subtle">No tokens were found in this project.</p> : null}
          </div>
          {components.length > 0 ? (
            <div className="max-h-40 overflow-auto rounded border border-border p-1" data-testid="design-system-components">
              <p className="text-foreground-subtle">Components and layout patterns</p>
              <ul className="text-ui-xs">
                {components.map((component) => (
                  <li key={component.name} data-testid="design-system-component" data-component={component.name} data-kind={component.kind} className="flex flex-wrap items-center gap-1">
                    <span className="rounded-sm bg-surface px-1">{component.kind}</span>
                    <span className="font-mono">{component.name}</span>
                    <span className="text-foreground-subtle">{component.selector}</span>
                    <span className="font-mono text-foreground-subtle">{component.source.path}:{component.source.line}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="flex items-center gap-1">
            <input
              aria-label="Design system name"              className="w-48 rounded border border-border bg-background px-1 py-0.5 text-ui-xs"
              value={name}
              onChange={(event) => setName(event.target.value)}
              data-testid="design-system-codebase-name"
            />
            <label className="flex items-center gap-1 text-ui-xs">
              <input type="checkbox" checked={makeDefault} onChange={(event) => setMakeDefault(event.target.checked)} data-testid="design-system-make-default" />
              Default for new designs
            </label>
            <Button
              size="xs"
              disabled={busy || tokens.length === 0 || invalid.length > 0}
              onClick={() => void publish()}
              data-testid="design-system-publish"
            >
              Publish
            </Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => setTokens(null)}>
              Cancel
            </Button>
            {invalid.length > 0 ? <span className="text-foreground-subtle">{invalid[0]!.name} has a value that cannot be used.</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
