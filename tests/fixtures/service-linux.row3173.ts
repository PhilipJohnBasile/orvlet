// Linux platform seam around the production entry; native credentials use only an explicit test API.
import { runServiceCommand } from "../../apps/orvlet-cli/packages/cli/src/serve/service-command.ts";
try {
  if (process.argv[2] === "check-provider-cipher") {
    const { readFile } = await import("node:fs/promises");
    const { createLocalHostServiceEncryption } = await import("../../apps/orvlet-cli/packages/cli/src/serve/local-host-service.ts");
    const ports = createLocalHostServiceEncryption(process.env, "linux");
    const sealed = await readFile(process.argv[3]!, "utf8");
    if (await ports.provider.decrypt(sealed) !== "fixture-provider-record") throw new Error("Provider cipher changed");
    let rejected = false;
    try { await ports.phone.decrypt(sealed); } catch { rejected = true; }
    if (!rejected) throw new Error("Native and provider key stores were conflated");
    console.log("Existing provider record readable; native control key remains separate.");
  } else process.exitCode = await runServiceCommand({
    argv: process.argv.slice(process.argv[2] === "service" ? 3 : 2), env: process.env,
    cwd: () => process.cwd(), version: "row3173-linux-fixture", stdout: process.stdout, stderr: process.stderr,
  }, "linux");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Service startup failed.");
  process.exitCode = 1;
}
