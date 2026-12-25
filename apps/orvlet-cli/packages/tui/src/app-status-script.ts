// Render projection only; the CLI owns executable admission and child cleanup.
import type {
  TuiStatusLineScript,
  TuiStatusLineScriptInput,
  TuiStatusLineScriptRunner,
} from "@orvlet/contracts";
import React from "react";

export interface TuiStatusScriptDisplay {
  text?: string;
  error?: string;
}

export function useTuiStatusScript(
  runner: TuiStatusLineScriptRunner | undefined,
  argv: TuiStatusLineScript,
  input: TuiStatusLineScriptInput,
  ownerRevision = 0,
): TuiStatusScriptDisplay {
  const [result, setResult] = React.useState<{
    argv: TuiStatusLineScript;
    ownerRevision: number;
    display: TuiStatusScriptDisplay;
  }>();
  const failedConfig = React.useRef<TuiStatusLineScript | undefined>(undefined);
  const encoded = JSON.stringify(input);
  React.useEffect(() => {
    if (!argv) {
      failedConfig.current = undefined;
      return;
    }
    if (failedConfig.current === argv) return;
    const controller = new AbortController();
    if (!runner) {
      failedConfig.current = argv;
      setResult({ argv, ownerRevision, display: { error: "unavailable" } });
      return;
    }
    // Coalesce bursts of model/usage/approval updates. No periodic script polling.
    const timer = setTimeout(() => {
      void Promise.resolve()
        .then(() =>
          runner(argv, JSON.parse(encoded) as TuiStatusLineScriptInput, controller.signal),
        )
        .then((value) => {
          if (controller.signal.aborted || value.status === "cancelled") return;
          if (value.status === "error") failedConfig.current = argv;
          setResult({
            argv,
            ownerRevision,
            display: value.status === "ok" ? { text: value.text } : { error: value.reason },
          });
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          failedConfig.current = argv;
          setResult({ argv, ownerRevision, display: { error: "command failed" } });
        });
    }, 100);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [argv, encoded, runner, ownerRevision]);
  return argv &&
    result &&
    result.argv === argv &&
    (result.ownerRevision === ownerRevision || result.display.error)
    ? result.display
    : {};
}
