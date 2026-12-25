// Child process of tests/encrypted-storage-conversion.test.ts: runs one conversion step and kills
// itself with SIGKILL after the given number of committed batches or files (no cleanup runs).
import { createHarnessService } from "./encrypted-storage-harness.ts";

const [root, osKeyHex, action, killAfterText] = process.argv.slice(2);
const killAfter = Number(killAfterText);
let units = 0;
const { service } = createHarnessService(root!, osKeyHex!, {
  batchSize: 7,
  afterUnit: () => {
    units += 1;
    if (killAfter > 0 && units >= killAfter) process.kill(process.pid, "SIGKILL");
  },
});
await service.start();
if (action === "encrypt") await service.enable({ encryptTitles: true });
else if (action === "decrypt") await service.disable();
else await service.resume();
await service.idle();
const status = await service.getStatus();
process.stdout.write(`${JSON.stringify(status)}\n`);
