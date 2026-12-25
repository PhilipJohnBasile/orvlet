// Host program for the "spares end when the host exits" test (ledger row 1871): prewarms two spares,
// prints their process ids, claims one and closes it, then returns without closing the other. Node
// must be able to exit on its own (a spare never keeps the host alive) and the unclaimed spare must be
// gone afterwards.
import { fileURLToPath } from "node:url";
import { prewarmAgent } from "../../src/prewarm.ts";

const agent = fileURLToPath(new URL("./fake-acp-agent-row1871.mjs", import.meta.url));
const options = { command: [process.execPath, agent], env: { ...process.env, ORVLET_FAKE_INIT_MS: "0" } };
const claimed = await prewarmAgent(options);
const spare = await prewarmAgent(options);
const first = await claimed.claim({ cwd: process.cwd() });
console.log(JSON.stringify({ claimedPid: claimed.pid, sparePid: spare.pid }));
await first.client.close();
// No close() for `spare`: process exit must end it.
