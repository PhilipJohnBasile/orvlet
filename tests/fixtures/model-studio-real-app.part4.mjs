// Model Studio whole-app acceptance, part 4 (row 2813): the OpenAI-compatible fine-tuning API on loopback, driven like an external
// script: upload a file, create a job on a real small model, poll to success, check the adapter, cancel a second job.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 1800 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.part4.mjs --python <python with mlx-lm> --model <small MLX model> --out <empty folder>
import { assert, check, dataRoot, join, modelId, openStudio, finishStudio, readFile, report, until, wants } from "./model-studio-session.mjs";

try {
  const { page, studio } = await openStudio();
  if (wants("ftapi")) {
    const api = studio.getByTestId("train-ftapi");
    await api.scrollIntoViewIfNeeded();
    await api.getByRole("checkbox", { name: "Accept OpenAI-style fine-tuning requests" }).click();
    await until(async () => (await api.getAttribute("data-enabled")) === "true", "API on", 20_000);
    const base = (await api.getByTestId("train-ftapi-url").innerText()).match(/Base URL: (http:\/\/127\.0\.0\.1:\d+\/v1)/u)[1];
    await api.getByRole("textbox", { name: "API key name" }).fill("fixture script");
    await api.getByTestId("train-ftapi-create-key").click();
    const key = (await api.getByTestId("train-ftapi-new-key").innerText()).match(/orvlet-ft-[0-9a-f]{64}/u)[0];
    const headers = { authorization: `Bearer ${key}` };
    assert.equal((await fetch(`${base}/fine_tuning/jobs`)).status, 401, "no key, no access");
    const rows = Array.from({ length: 40 }, (_, i) => JSON.stringify({ messages: [{ role: "user", content: `Say the codeword number ${i % 5}.` }, { role: "assistant", content: `CODEWORD-${i % 5}-ORVLET` }] })).join("\n") + "\n";
    const form = new FormData();
    form.set("purpose", "fine-tune");
    form.set("file", new Blob([rows], { type: "application/jsonl" }), "codewords.jsonl");
    const file = await (await fetch(`${base}/files`, { method: "POST", headers, body: form })).json();
    assert.equal(file.object, "file", JSON.stringify(file));
    const created = await (await fetch(`${base}/fine_tuning/jobs`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ training_file: file.id, model: modelId, suffix: "codewords", hyperparameters: { n_epochs: 3, batch_size: 4 } }) })).json();
    assert.equal(created.object, "fine_tuning.job", JSON.stringify(created));
    let job = created;
    await until(async () => { job = await (await fetch(`${base}/fine_tuning/jobs/${created.id}`, { headers })).json(); return ["succeeded", "failed", "cancelled"].includes(job.status); }, "fine-tuning job finished", 900_000);
    assert.equal(job.status, "succeeded", JSON.stringify(job));
    const adapterId = job.metadata.orvlet_adapter;
    const record = JSON.parse(await readFile(join(dataRoot, "adapters", adapterId, ".orvlet-adapter.json"), "utf8"));
    report.notes.ftapi = { jobId: job.id, fineTunedModel: job.fine_tuned_model, adapterId, iterations: record.iterations, finalValidLoss: record.finalValidLoss };
    const longForm = new FormData();
    longForm.set("purpose", "fine-tune");
    longForm.set("file", new Blob([rows.repeat(10)], { type: "application/jsonl" }), "codewords-long.jsonl");
    const longFile = await (await fetch(`${base}/files`, { method: "POST", headers, body: longForm })).json();
    const second = await (await fetch(`${base}/fine_tuning/jobs`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ training_file: longFile.id, model: modelId, hyperparameters: { n_epochs: 20, batch_size: 1 } }) })).json();
    const statusOf = async () => (await (await fetch(`${base}/fine_tuning/jobs/${second.id}`, { headers })).json());
    await until(async () => (await statusOf()).status === "running", "second job running", 120_000);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await fetch(`${base}/fine_tuning/jobs/${second.id}/cancel`, { method: "POST", headers });
    let last;
    await until(async () => { last = await statusOf(); return ["cancelled", "failed", "succeeded"].includes(last.status); }, "second job ended", 120_000);
    assert.equal(last.status, "cancelled", JSON.stringify(last));
    check(`2813: a script uploaded ${file.id}, created ${job.id} on ${modelId} through ${base}, it succeeded as ${job.fine_tuned_model} (${record.iterations} iterations, held-out loss ${record.finalValidLoss}), the adapter ${adapterId} exists, a second job was cancelled, and a request without a key got 401`);
    await page.screenshot({ path: join((await import("./model-studio-session.mjs")).out, "ftapi.png") });
  }
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
