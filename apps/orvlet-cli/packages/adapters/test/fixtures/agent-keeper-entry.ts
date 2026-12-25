// Test entry for the agent keeper (the CLI runs the same program as `orvlet external-agent __keeper`).
import { runAgentKeeperProgram } from "@orvlet/shared/agent-keeper-program";

process.exit(await runAgentKeeperProgram());
