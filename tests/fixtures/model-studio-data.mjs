// Tiny deterministic domains (completion rows) so a 135M model overfits quickly and a router can tell them apart.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const LAW = ["the court held that", "plaintiff filed a motion", "the statute requires notice", "defendant appealed the verdict", "the judge ruled the evidence", "counsel argued the clause"];
const COOK = ["simmer the onions in", "whisk the eggs with", "bake the bread at", "season the soup with", "knead the dough then", "roast the potatoes with"];
const ENDS_LAW = ["the contract was void.", "to dismiss the claim.", "to the tenant in writing.", "to the higher court.", "inadmissible at trial.", "bars all damages."];
const ENDS_COOK = ["butter until golden.", "sugar and fold in flour.", "two hundred degrees for an hour.", "salt pepper and thyme.", "let it rise overnight.", "garlic and rosemary."];
export async function writeStudioData(data) {
await mkdir(data, { recursive: true });
const rows = (starts, ends, count, offset) => Array.from({ length: count }, (_, i) => JSON.stringify({ prompt: `${starts[(i + offset) % 6]} ${["alpha", "beta", "gamma", "delta"][i % 4]}:`, completion: ` ${ends[(i * 5 + offset) % 6]}` })).join("\n") + "\n";
const lawFile = join(data, "law.jsonl");
const cookFile = join(data, "cooking.jsonl");
const overfitFile = join(data, "overfit.jsonl");
const lawHeldOut = join(data, "heldout-law.jsonl");
const evalFile = join(data, "heldout-mixed.jsonl");
await writeFile(lawFile, rows(LAW, ENDS_LAW, 72, 0));
await writeFile(cookFile, rows(COOK, ENDS_COOK, 72, 0));
await writeFile(overfitFile, rows(LAW, ENDS_LAW, 24, 1));
await writeFile(join(data, "xtok-heldout.jsonl"), rows(LAW, ENDS_LAW, 12, 1).split("\n").map((l) => l.replace(/alpha|beta|gamma|delta/gu, (w) => ({ alpha: "epsilon", beta: "zeta", gamma: "eta", delta: "theta" })[w])).join("\n"));
await writeFile(lawHeldOut, rows(LAW, ENDS_LAW, 12, 3));
await writeFile(evalFile, rows(LAW, ENDS_LAW, 10, 3) + rows(COOK, ENDS_COOK, 10, 3));

return { lawFile, cookFile, overfitFile, lawHeldOut, evalFile };
}
