// Entry of the provider host keeper program (specs/persistent-provider-hosts.md), built as
// out/main/providerHostKeeper.js and run by Orvlet's executable as Node. The program itself is
// shared with the CLI's `orvlet engine __keeper` (`@orvlet/shared/provider-host-keeper`).
import { runProviderHostKeeperProgram } from "@orvlet/shared/provider-host-keeper-program";

void runProviderHostKeeperProgram().then((code) => process.exit(code));
