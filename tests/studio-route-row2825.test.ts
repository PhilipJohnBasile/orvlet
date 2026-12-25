// Row 2825 (specs/model-studio-route-row2825.md): the hashed naive-Bayes router separates domains, a routed score
// uses the chosen expert per row, and the verdict compares it with the general model.
import assert from "node:assert/strict";
import test from "node:test";
import { combineRouted, routeRecordSchema, rowText, routerAccuracy, routeText, splitRouterExamples, trainRouter } from "../packages/shared/src/train-and-export/index.ts";

const law = ["the court held that the contract clause was void", "plaintiff filed a motion to dismiss the claim", "the statute requires written notice to the tenant", "defendant appealed the verdict to the higher court", "the judge ruled the evidence inadmissible at trial", "counsel argued the liability clause bars damages"];
const cook = ["simmer the onions in butter until golden", "whisk the eggs with sugar and fold in flour", "bake the bread at two hundred degrees for an hour", "season the soup with salt pepper and fresh thyme", "knead the dough then let it rise overnight", "roast the potatoes with garlic and rosemary"];
const labelled = [...law.map((text) => ({ domain: "law", text })), ...cook.map((text) => ({ domain: "cooking", text }))];

test("the router separates domains it has not seen exact sentences from", () => {
  const { train, held } = splitRouterExamples(labelled);
  assert.equal(held.length, 2);
  const router = trainRouter(train);
  assert.equal(routeText(router, "the court dismissed the claim against the tenant").domain, "law");
  assert.equal(routeText(router, "fold the sugar into the butter and bake").domain, "cooking");
  assert.ok(routerAccuracy(router, held) >= 0.5);
  assert.ok(routerAccuracy(trainRouter(labelled), labelled) >= 0.99);
  assert.throws(() => trainRouter(law.map((text) => ({ domain: "law", text }))), /two domains/);
});

test("row text comes from prompt, user turns or text", () => {
  assert.equal(rowText({ prompt: "p", completion: "c" }), "p");
  assert.equal(rowText({ messages: [{ role: "system", content: "s" }, { role: "user", content: "u1" }, { role: "assistant", content: "a" }, { role: "user", content: "u2" }] }), "u1 u2");
  assert.equal(rowText({ text: "t" }), "t");
  assert.equal(rowText(5), "");
});

test("routed loss takes each row from the expert the router chose; the verdict compares it with the general model", () => {
  const router = trainRouter(labelled);
  const texts = ["the court ruled on the contract", "bake the bread with butter", "the statute binds the defendant", "roast the garlic and thyme"];
  const perExpert = { law: [1, 5, 1, 5], cooking: [5, 1, 5, 1] };
  const better = combineRouted(router, texts, perExpert, [3, 3, 3, 3], "base model", { accuracy: 1, examples: 2 });
  assert.deepEqual(better.routedTo, { law: 2, cooking: 2 });
  assert.equal(better.routedLoss, 1);
  assert.equal(better.generalLoss, 3);
  assert.equal(better.verdict, "routing-better");
  assert.equal(combineRouted(router, texts, perExpert, [0.5, 0.5, 0.5, 0.5], "base model", { accuracy: 1, examples: 2 }).verdict, "general-better");
  assert.equal(better.expertLoss.law, 3);
});

test("a saved route record round-trips through its schema", () => {
  const router = trainRouter(labelled);
  const sha = "a".repeat(64);
  const record = { id: "legal-kitchen", baseModel: "base", experts: [{ domain: "law", adapterId: "law-v1", adapterSHA256: sha }, { domain: "cooking", adapterId: "cook-v1", adapterSHA256: sha }], router, evaluationSetSHA256: sha, evaluationSetVersion: "v1", evaluation: { rows: 4, generalLoss: 3, routedLoss: 1, expertLoss: { law: 3, cooking: 3 }, routedTo: { law: 2, cooking: 2 }, routerHeldOutAccuracy: 1, routerHeldOutExamples: 2, generalLabel: "base model", verdict: "routing-better" }, createdAt: 1 };
  assert.deepEqual(routeRecordSchema.parse(JSON.parse(JSON.stringify(record))), record);
});
