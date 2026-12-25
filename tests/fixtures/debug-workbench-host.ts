// A stand-in Local Host for tests/debug-workbench-security.test.ts: it starts one debug session of
// `program.js` in the given workspace and then waits to be killed (the test kills it with SIGKILL
// and checks that the debuggee does not outlive it).
import { createDebugWorkbenchService } from "../../packages/services/src/debug-workbench/debugWorkbenchService.js";
import { workbenchEnvironment } from "../../packages/services/src/debug-workbench/workbenchPolicy.js";

const [workspacePath, dataRoot] = process.argv.slice(2);
const service = createDebugWorkbenchService({
  dataRoot: () => dataRoot!,
  isFolderTrusted: async () => true,
  environment: async () => workbenchEnvironment(process.env, undefined),
});
await service.launch({ workspace: { workspacePath: workspacePath! }, program: "program.js" });
process.stdout.write("launched\n");
setInterval(() => undefined, 1000);
