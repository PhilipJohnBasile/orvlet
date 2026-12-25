import { useState } from "react";
import type { OrvletExtensionInfo, OrvletExtensionsTestResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";

/** Runs one extension's offline tests on the workspace's host (specs/extension-test-harness.md). */
export type RunExtensionTests = (id: string) => Promise<OrvletExtensionsTestResult>;

/** Why "Run tests" is unavailable for this extension, or null when it can run. */
export function extensionTestsBlockedReason(extension: OrvletExtensionInfo): string | null {
  if (extension.status === "blocked") return "The extension allowlist blocks this extension.";
  if (extension.source === "project" && extension.status !== "loaded") {
    return "Project extensions run their tests only while they load.";
  }
  return null;
}

/** "Run tests" and the pass/fail list of the last run. */
export function ExtensionTestRunner({ extension, runTests }: { extension: OrvletExtensionInfo; runTests: RunExtensionTests }) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<OrvletExtensionsTestResult | null>(null);
  const blocked = extensionTestsBlockedReason(extension);
  const run = async () => {
    setRunning(true);
    try {
      setResult(await runTests(extension.id));
    } finally {
      setRunning(false);
    }
  };
  const report = result?.ok ? result.report : undefined;
  return (
    <div className="space-y-2" data-testid={`settings-extension-tests-${extension.id}`}>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-ui-sm font-medium text-foreground">Tests</p>
          <p className="text-ui-sm text-foreground-subtle">
            {blocked ?? "Runs the recorded cases in tests/*.test.json offline: no model, network or sessions."}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={running || blocked !== null}
          data-testid={`settings-extension-run-tests-${extension.id}`}
          onClick={() => void run()}
        >
          {running ? "Running…" : "Run tests"}
        </Button>
      </div>
      {result && !result.ok ? (
        <p className="text-ui-sm text-foreground" role="status">
          {result.message}
        </p>
      ) : null}
      {report ? (
        <div className="space-y-1" role="status" data-testid={`settings-extension-test-report-${extension.id}`}>
          <p className="text-ui-sm font-medium text-foreground">
            {report.files.length === 0
              ? "No tests found."
              : `${report.passed} passed, ${report.failed} failed`}
          </p>
          {report.loadError ? <p className="text-ui-sm text-destructive">Loading failed: {report.loadError}</p> : null}
          <ul className="space-y-0.5">
            {report.cases.map((entry) => (
              <li key={`${entry.file}:${entry.name}`} className="break-words text-ui-sm text-foreground-subtle">
                <span className={entry.passed ? "text-foreground" : "text-destructive"}>{entry.passed ? "Pass" : "Fail"}</span>
                {" · "}
                {entry.file} › {entry.name}
                {entry.message ? ` — ${entry.message}` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
