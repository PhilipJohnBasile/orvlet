// Child process of tests/artifact-encryption.test.ts: starts one artifact encryption change and kills
// itself with SIGKILL after the given number of rewritten files (no cleanup runs, locks stay behind).
import { createHarnessService } from "./encrypted-storage-harness.ts";

const [root, osKeyHex, action, killAfterText] = process.argv.slice(2);
const killAfter = Number(killAfterText);
let units = 0;
const { service } = createHarnessService(root!, osKeyHex!, {
  afterArtifactUnit: () => {
    units += 1;
    if (killAfter > 0 && units >= killAfter) process.kill(process.pid, "SIGKILL");
  },
});
if (action === "encrypt") await service.enableArtifactEncryption({ scopes: { artifacts: true, reviewComments: true } });
else if (action === "rotate") await service.rotateArtifactKey();
else if (action === "decrypt") await service.disableArtifactEncryption();
await service.idle();
process.stdout.write(`${JSON.stringify(await service.getArtifactStatus())}\n`);
