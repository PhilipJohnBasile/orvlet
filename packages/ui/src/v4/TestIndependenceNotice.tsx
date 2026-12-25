import { useState } from "react";
import type { TestIndependenceOutcome } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import type { SelfWrittenTestPair } from "@/v4/selfWrittenTests.js";

export const TID_TEST_INDEPENDENCE_NOTICE = "test-independence-notice";
export const TID_TEST_INDEPENDENCE_RUN = "test-independence-run";
export const TID_TEST_INDEPENDENCE_RESULT = "test-independence-result";

export function describeOutcome(outcome: TestIndependenceOutcome): string {
  if (outcome.status === "no-test-command" || outcome.status === "rejected-path") return outcome.reason;
  if (outcome.status === "baseline-failed") return "The tests already fail before any change, so nothing was mutated.";
  if (outcome.status === "no-mutants") return "Nothing in the implementation could be mutated.";
  if (outcome.survived.length === 0) return `All ${outcome.total} injected faults made the tests fail (${outcome.command.join(" ")}).`;
  const lines = outcome.survived.map((mutant) => `${mutant.file}:${mutant.line} ${mutant.original.trim()} → ${mutant.mutated.trim()}`);
  return `${outcome.survived.length} of ${outcome.total} injected faults did not fail the tests:\n${lines.join("\n")}`;
}

/** Advisory flag under a turn's changed files: the same agent wrote the tests and the code they cover. */
export function TestIndependenceNotice({ workspacePath, pairs }: { workspacePath: string; pairs: SelfWrittenTestPair[] }) {
  const { taskOutputService } = useServices();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  if (pairs.length === 0 || !taskOutputService?.checkTestIndependence) return null;
  const tests = [...new Set(pairs.map((pair) => pair.test))];
  const sources = [...new Set(pairs.map((pair) => pair.source))];
  const run = async () => {
    setBusy(true);
    try {
      setResult(describeOutcome(await taskOutputService.checkTestIndependence!({ workspacePath, tests, sources })));
    } catch (error) {
      setResult(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-testid={TID_TEST_INDEPENDENCE_NOTICE} className="border-t border-border px-2 py-2 text-ui-base">
      <p className="text-foreground-subtle">
        The agent wrote both these tests and the code they cover, so passing proves less. Check them by injecting faults into a scratch copy
        of the project (your files are not changed).
      </p>
      <Button type="button" size="sm" variant="outline" data-testid={TID_TEST_INDEPENDENCE_RUN} disabled={busy} onClick={() => void run()}>
        {busy ? "Checking…" : "Check the tests"}
      </Button>
      {result ? (
        <pre data-testid={TID_TEST_INDEPENDENCE_RESULT} className="mt-2 whitespace-pre-wrap text-ui-base">{result}</pre>
      ) : null}
    </div>
  );
}
