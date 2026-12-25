// How to start this same CLI again as a child (headless evaluation runs, `orvlet serve` and
// `orvlet agent run` ACP sessions).
import { isSea } from "node:sea";

export function resolveSelfInvocation(): {
  file: string;
  prefixArgs: string[];
  env: Record<string, string>;
} {
  // Inside the desktop app the CLI runs on Electron's own Node; the child must run in Node mode too.
  const env: Record<string, string> = process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};
  if (isSea()) return { file: process.execPath, prefixArgs: [], env };
  const entry = process.argv[1];
  if (!entry) throw new Error("Cannot determine the orvlet entry point to start a child process.");
  return { file: process.execPath, prefixArgs: [...process.execArgv, entry], env };
}
