// Model Studio whole-app acceptance, part 2 (rows 2812, 2817, 2824, 2825 and the Model Studio model operations): trains two small
// experts, then publishes and imports a signed bundle, averages adapters, trains jobs together, and routes between experts.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 2400 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.part2.mjs --python <python with mlx-lm> --model <MLX model folder> --out <empty folder> [--only a,b]
import { adapterIdOf, assert, exec, dataRoot, modelsDirectory, folder, modelId, training, readFile, writeFile, mkdir, rm, cp, stat, join, until, python, out, report, check, wants, lawFile, cookFile, overfitFile, evalFile, openStudio, finishStudio } from "./model-studio-session.mjs";

try {
  const { page, studio, answer, setForm, startAndWait, adapterIds } = await openStudio();
  // Two quick experts: law-v1 and cook-v1.
  for (const [file, name] of [[lawFile, "law-v1"], [cookFile, "cook-v1"]]) {
    await setForm({ file, name, iterations: 60, learningRate: "0.0001", batch: 4, extra: { "Stop early after": 0 } });
    await startAndWait(name);
  }
  const lineage = studio.getByTestId("train-studio-lineage");
  // ---- Row 2817: publish, tamper, import.
  if (wants("bundle")) {
    await lineage.getByRole("combobox", { name: "Lineage adapter" }).selectOption({ label: "law-v1" });
    const bundleBox = studio.getByTestId("train-studio-bundle");
    const outRoot = join(out, "bundles");
    await mkdir(outRoot, { recursive: true });
    await answer(outRoot);
    await bundleBox.getByTestId("train-studio-publish-folder").click();
    const note = bundleBox.getByTestId("train-studio-bundle-note");
    await until(async () => /Published law-v1/u.test(await note.innerText().catch(() => "")), "bundle published", 120_000);
    const bundlePath = join(outRoot, "law-v1.orvlet-model");
    const manifest = JSON.parse(await readFile(join(bundlePath, "bundle.json"), "utf8"));
    assert.ok((await stat(join(bundlePath, "bundle.sig"))).isFile());
    assert.ok(manifest.files.some((f) => f.role === "adapter") && manifest.files.some((f) => f.role === "card") && manifest.files.some((f) => f.role === "recipe"));
    report.notes.bundle = { note: await note.innerText(), files: manifest.files.map((f) => `${f.path} ${f.sha256.slice(0, 8)}`), signer: manifest.signer.fingerprint };
    check(`2817: published a signed bundle (${manifest.files.length} files, signer ${manifest.signer.fingerprint.slice(0, 12)}…): ${await note.innerText()}`);
    // A tampered copy is refused and imports nothing.
    const tampered = join(out, "bundles-tampered", "law-v1.orvlet-model");
    await cp(bundlePath, tampered, { recursive: true });
    await writeFile(join(tampered, "adapter", "adapters.safetensors"), Buffer.from("tampered"));
    await rm(join(dataRoot, "adapters", await adapterIdOf("law-v1")), { recursive: true, force: true });
    await answer(tampered);
    await bundleBox.getByTestId("train-studio-import").click();
    await until(async () => /Not imported/u.test(await note.innerText().catch(() => "")), "tampered bundle refused", 60_000);
    const refused = await note.innerText();
    assert.match(refused, /does not match its recorded SHA-256|signature/u);
    assert.ok(!(await adapterIds()).includes(await adapterIdOf("law-v1")), "nothing was imported from the tampered bundle");
    check(`2817: a tampered bundle was refused ("${refused.slice(0, 160)}") and law-v1 did not reappear`);
    await answer(bundlePath);
    await bundleBox.getByTestId("train-studio-import").click();
    await until(async () => /Imported law-v1/u.test(await note.innerText().catch(() => "")), "bundle imported", 120_000);
    assert.ok((await adapterIds()).includes(await adapterIdOf("law-v1")));
    const reimported = JSON.parse(await readFile(join(dataRoot, "adapters", await adapterIdOf("law-v1"), ".orvlet-adapter.json"), "utf8"));
    assert.equal(reimported.adapterSHA256, manifest.files.find((f) => f.path === "adapter/adapters.safetensors").sha256);
    check(`2817: the good bundle verified (hashes and signature) and law-v1 reappeared with the same weights hash ${reimported.adapterSHA256.slice(0, 12)}…`);
    await page.screenshot({ path: join(out, "bundle.png") });
  }

  // ---- Row 2824: soup of law-v1 and cook-v1.
  if (wants("soup")) {
    const soup = studio.getByTestId("train-soup");
    await soup.scrollIntoViewIfNeeded();
    await soup.getByRole("checkbox", { name: "Average law-v1" }).click();
    await soup.getByRole("checkbox", { name: "Average cook-v1" }).click();
    await answer(evalFile);
    await soup.getByTestId("train-soup-choose-set").click();
    await soup.getByRole("textbox", { name: "Soup points" }).fill("5");
    await soup.getByTestId("train-soup-sweep").click();
    const result = soup.getByTestId("train-soup-result");
    await result.waitFor({ timeout: 900_000 });
    const points = await result.getByTestId("train-soup-point").allInnerTexts();
    assert.equal(points.length, 5);
    assert.ok(await soup.getByTestId("train-soup-plot").count());
    report.notes.soup = { points, best: await result.getAttribute("data-best") };
    await soup.getByRole("textbox", { name: "Soup adapter name" }).fill("soup-mix");
    await soup.getByTestId("train-soup-save").click();
    await soup.getByTestId("train-soup-note").waitFor({ timeout: 300_000 });
    const record = JSON.parse(await readFile(join(dataRoot, "adapters", "soup-mix", ".orvlet-adapter.json"), "utf8"));
    assert.equal(record.soup.length, 2);
    const cfg = JSON.parse(await readFile(join(dataRoot, "adapters", "soup-mix", "adapter_config.json"), "utf8"));
    check(`2824: soup sweep scored 5 mixing points on the held-out set (${points.map((p) => p.replace(/\s+/gu, " ")).join(" | ")}); the chosen point was saved as adapter soup-mix (rank ${cfg.lora_parameters.rank}, parents ${record.soup.map((s) => `${s.adapter}@${s.weight}`).join(", ")})`);
    await page.screenshot({ path: join(out, "soup.png") });
  }

  // ---- Row 2812: compatible LoRA jobs trained together, compared with their solo runs, and one cancelled mid-run.
  if (wants("together")) {
    const together = studio.getByTestId("train-together");
    await together.scrollIntoViewIfNeeded();
    await together.getByRole("combobox", { name: "Together base model" }).selectOption(modelId);
    for (const file of [lawFile, cookFile]) { await answer(file); await together.getByTestId("train-together-add").click(); }
    await together.getByRole("textbox", { name: "Together job 1 name" }).fill("tog-law");
    await together.getByRole("textbox", { name: "Together job 2 name" }).fill("tog-cook");
    await together.getByRole("textbox", { name: "Together iterations" }).fill("40");
    await together.getByTestId("train-together-start").click();
    const record = together.getByTestId("train-together-record");
    await until(async () => ["completed", "failed", "stopped"].includes((await record.getAttribute("data-state").catch(() => null)) ?? ""), "batch finished", 900_000);
    assert.equal(await record.getAttribute("data-state"), "completed", await record.innerText());
    assert.equal(await record.getAttribute("data-solo-ok"), "true", await record.innerText());
    const saved = JSON.parse(await readFile(join(training, "studio", "together.json"), "utf8")).records[0];
    report.notes.together = { members: saved.members, solo: saved.solo, seconds: saved.seconds };
    assert.ok((await adapterIds()).includes("tog-law") && (await adapterIds()).includes("tog-cook"));
    const loads = await exec(python, ["-E", "-s", "-B", "-c", `import sys; from mlx_lm import load, generate; m,t=load(sys.argv[1], adapter_path=sys.argv[2]); print(generate(m,t,prompt='the court held that alpha:',max_tokens=8,verbose=False))`, join(modelsDirectory, folder), join(dataRoot, "adapters", "tog-law")], { maxBuffer: 1 << 24 });
    report.notes.togetherAdapterAnswer = loads.stdout.trim();
    check(`2812: tog-law and tog-cook trained in ONE batch (${saved.sharedModules} shared base layers, ${saved.seconds}s); each equals its solo run (${saved.solo.checks.map((c) => `${c.id}: weights ${(c.maxRelativeWeightDifference * 100).toExponential(1)}% apart, held-out loss ${c.relativeValidLossDifference === null ? "n/a" : (c.relativeValidLossDifference * 100).toFixed(2) + "%"} apart`).join("; ")}); the saved adapter loads in mlx-lm and answers "${report.notes.togetherAdapterAnswer.slice(0, 60)}"`);
    // Second batch: cancel one job while the others keep going.
    for (const [file, label] of [[lawFile, "a"], [cookFile, "b"], [overfitFile, "c"]]) { await answer(file); await together.getByTestId("train-together-add").click(); report.notes[`togetherAdd${label}`] = true; }
    await together.getByRole("textbox", { name: "Together job 1 name" }).fill("cx-law");
    await together.getByRole("textbox", { name: "Together job 2 name" }).fill("cx-cook");
    await together.getByRole("textbox", { name: "Together job 3 name" }).fill("cx-over");
    await together.getByRole("textbox", { name: "Together iterations" }).fill("600");
    await together.getByRole("checkbox", { name: "Compare each with its solo run" }).click();
    await together.getByTestId("train-together-start").click();
    await until(async () => (await together.locator('[data-testid="train-together-member"][data-name="cx-cook"][data-state="running"]').count()) > 0, "batch running", 120_000);
    await together.getByRole("button", { name: "Stop cx-cook" }).click();
    await until(async () => ["completed", "failed"].includes((await record.getAttribute("data-state").catch(() => null)) ?? ""), "second batch finished", 900_000);
    const second = JSON.parse(await readFile(join(training, "studio", "together.json"), "utf8")).records[0];
    const byName = Object.fromEntries(second.members.map((m) => [m.name, m]));
    report.notes.togetherCancel = second.members;
    assert.equal(byName["cx-cook"].state, "stopped");
    assert.ok(byName["cx-cook"].iteration < 600, `the cancelled job stopped early: ${byName["cx-cook"].iteration}`);
    assert.equal(byName["cx-law"].state, "completed");
    assert.equal(byName["cx-over"].iteration, 600);
    assert.ok((await adapterIds()).includes("cx-cook"), "the cancelled job's adapter was saved");
    check(`2812: stopping cx-cook at step ${byName["cx-cook"].iteration} left cx-law and cx-over to finish all 600 steps; the stopped job's adapter was still saved`);
    await together.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(out, "together.png") });
  }

  // ---- Row 2825: route between law-v1 and cook-v1.
  if (wants("route")) {
    const route = studio.getByTestId("train-route");
    await route.scrollIntoViewIfNeeded();
    await route.getByRole("checkbox", { name: "Route to law-v1" }).click();
    await route.getByRole("checkbox", { name: "Route to cook-v1" }).click();
    await route.getByRole("textbox", { name: "Domain of law-v1" }).fill("law");
    await route.getByRole("textbox", { name: "Domain of cook-v1" }).fill("cooking");
    await answer(evalFile);
    await route.getByTestId("train-route-choose-set").click();
    await route.getByRole("textbox", { name: "Route name" }).fill("law-kitchen");
    await route.getByTestId("train-route-evaluate").click();
    const result = route.getByTestId("train-route-result");
    await result.waitFor({ timeout: 900_000 });
    const text = await result.innerText();
    const saved = JSON.parse(await readFile(join(training, "studio", "routes.json"), "utf8")).records[0];
    report.notes.route = { text, evaluation: saved.evaluation };
    assert.ok(saved.evaluation.routerHeldOutAccuracy >= 0.8, `the router tells the domains apart: ${saved.evaluation.routerHeldOutAccuracy}`);
    assert.ok(saved.evaluation.routedTo.law >= 8 && saved.evaluation.routedTo.cooking >= 8, JSON.stringify(saved.evaluation.routedTo));
    await route.getByRole("textbox", { name: "Prompt to route" }).fill("the court held that the clause");
    await route.getByTestId("train-route-try").click();
    await until(async () => /law/u.test(await route.getByTestId("train-route-routed").innerText().catch(() => "")), "prompt routed", 30_000);
    const exportOut = join(out, "routes");
    await mkdir(exportOut, { recursive: true });
    await answer(exportOut);
    await route.getByTestId("train-route-export").click();
    await route.getByTestId("train-route-note").waitFor({ timeout: 120_000 });
    const routeManifest = JSON.parse(await readFile(join(exportOut, "law-kitchen.orvlet-model", "bundle.json"), "utf8"));
    assert.equal(routeManifest.kind, "route");
    check(`2825: route law-kitchen: router held-out accuracy ${saved.evaluation.routerHeldOutAccuracy}, routed ${JSON.stringify(saved.evaluation.routedTo)}; ${text.split("\n")[0]}; "the court held…" routes to law; exported as one signed route bundle (${routeManifest.files.length} files)`);
    await page.screenshot({ path: join(out, "route.png") });
  }
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
