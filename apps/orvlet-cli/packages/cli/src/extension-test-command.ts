// `orvlet extension test <path>` (specs/extension-test-harness.md): runs an extension's recorded
// tests offline in the test harness and prints one line per case. Exit code 0 when every case
// passes, 1 when a case fails or the extension does not load, 2 for a usage error.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";

const USAGE = `Usage:
  orvlet extension test <extension folder or file> [--json]

Runs the extension's tests (tests/*.test.json in its folder, or <name>.test.json beside a
single-file extension) offline: no model, no network, no sessions, no files outside the extension.
`;

type ExtensionTestDependencies = RunDependencies & {
  loadBootstrapModule?: () => Promise<Pick<typeof import("@orvlet/bootstrap"), "runExtensionTests" | "formatExtensionTestReport">>;
};

export async function runExtensionCommand(ctx: RunContext, args: string[], deps: ExtensionTestDependencies): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch (error) {
    ctx.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  if (parsed.values.help) {
    ctx.stdout.write(USAGE);
    return 0;
  }
  const [action, target, ...rest] = parsed.positionals;
  if (action !== "test" || !target || rest.length > 0) {
    ctx.stderr.write(USAGE);
    return 2;
  }
  const bootstrap = await (deps.loadBootstrapModule ?? (() => import("@orvlet/bootstrap")))();
  let report: Awaited<ReturnType<typeof bootstrap.runExtensionTests>>;
  try {
    report = await bootstrap.runExtensionTests({ path: resolve((deps.cwd ?? process.cwd)(), target) });
  } catch (error) {
    ctx.stderr.write(`orvlet extension test: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  ctx.stdout.write(parsed.values.json ? `${JSON.stringify(report, null, 2)}\n` : bootstrap.formatExtensionTestReport(report));
  return report.failed === 0 && report.cases.length > 0 ? 0 : 1;
}

function parse(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
}
