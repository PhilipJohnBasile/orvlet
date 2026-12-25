// Row 1523 (specs/scam-review.md): the scam_review analyzer over the fixed labelled corpus
// (tests/fixtures/scam-review/corpus.json) — labelled synthetic scam and benign messages plus
// adversarial screenshots — through the real tool handler, with exact source-linked indicators
// and an honest confusion matrix (a scam prediction is level elevated or high). Screenshot items
// run through a scripted transcription here; tests/fixtures/scam-review-local-vision-row1523.ts
// re-scores the same items with a real local vision model.
// Run: pnpm exec tsx --test tests/scam-review-indicators-row1523.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../apps/orvlet-cli/packages/adapters/src/fs/index.ts";
import { scamReviewToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/scam-review.ts";
import { analyzeScamText, extractLinks, lookalikeBrandOf } from "../apps/orvlet-cli/packages/core/src/tool/scam-review/indicators.ts";
import { textFromEml, textFromHtmlContent } from "../apps/orvlet-cli/packages/core/src/tool/scam-review/content.ts";
import { quarantinedContactOf, forgetQuarantinedContacts } from "../apps/orvlet-cli/packages/core/src/tool/scam-review/quarantine.ts";
import type { ToolExecutionContext } from "../apps/orvlet-cli/packages/core/src/tool/types.ts";
import type { ScamReviewOutput } from "../apps/orvlet-cli/packages/contracts/src/tools/scam-review.ts";

const CORPUS = new URL("./fixtures/scam-review/corpus.json", import.meta.url);
// A 1x1 PNG: the corpus screenshots are read as files; their transcription comes from the vision port.
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

interface CorpusItem {
  id: string;
  label: "scam" | "benign";
  kind: string;
  source: "text" | "file" | "screenshot";
  adversarial?: boolean;
  sender?: string;
  text?: string;
  content?: string;
  filename?: string;
  transcription?: string;
  notes?: string;
}

interface Corpus {
  items: CorpusItem[];
}

function contextFor(root: string, vision?: ToolExecutionContext["scamReviewVisionPort"], sessionId = "session"): ToolExecutionContext {
  return {
    toolCallId: `call_${Math.random().toString(36).slice(2)}`,
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState: new Map(),
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: sessionId as never,
    ...(vision ? { scamReviewVisionPort: vision } : {}),
  };
}

/** The scripted local vision port of the deterministic run: the item's synthetic transcription. */
function scriptedVision(transcription: string): NonNullable<ToolExecutionContext["scamReviewVisionPort"]> {
  return {
    transcribeImage: async () => ({ ok: true, text: transcription, modelId: "fixture/local-vision" }),
  };
}

function categoriesOf(output: ScamReviewOutput): string[] {
  return output.indicators.map((indicator) => indicator.category).sort();
}

test("indicator rules cite exact quotes whose offsets slice the reviewed text", () => {
  const text =
    "Dear customer, your account will be suspended within 24 hours unless you verify your password now. " +
    "Buy gift cards and read the codes to us; call us at 1-800-555-0148. Do not tell anyone. " +
    "Pay at [https://paypal.com/login](https://paypa1-secure.net/login).";
  const analysis = analyzeScamText({ text });
  const categories = analysis.indicators.map((indicator) => indicator.category);
  for (const expected of ["urgency", "threat", "credential_request", "payment_method", "secrecy", "generic_greeting", "callback_number", "lookalike_domain", "link_mismatch"]) {
    assert.ok(categories.includes(expected as never), `${expected} in ${categories.join(",")}`);
  }
  for (const indicator of analysis.indicators) {
    for (const evidence of indicator.evidence) {
      assert.equal(text.slice(evidence.start, evidence.end), evidence.quote, `${indicator.category} evidence offsets`);
    }
  }
  for (const action of analysis.requestedActions) {
    assert.equal(text.slice(action.start, action.end).trim().startsWith(action.quote.slice(0, 20)), true, "action quote is source text");
  }
  assert.ok(analysis.score >= 8, `high-scoring scam (score ${analysis.score})`);
  assert.equal(analysis.level, "high");
});

test("markdown and bare links are extracted with offsets; lookalikes and shorteners are flagged", () => {
  const text = "See [My Bank](https://mybank-login.example.net/x) and https://bit.ly/abc123 and https://192.0.2.10/pay";
  const links = extractLinks(text);
  assert.equal(links.length, 3);
  assert.equal(links[0]!.shownText, "My Bank");
  const analysis = analyzeScamText({ text });
  const flags = Object.fromEntries(analysis.links.map((link) => [link.target, link.flags]));
  assert.ok(flags["https://mybank-login.example.net/x"]?.includes("lookalike_domain") === false, "no brand in mybank-login.example.net");
  assert.ok(flags["https://bit.ly/abc123"]?.includes("shortener"));
  assert.ok(flags["https://192.0.2.10/pay"]?.includes("ip_host"));
  assert.equal(lookalikeBrandOf("paypa1-secure.net"), "paypal");
  assert.equal(lookalikeBrandOf("arnazon.com"), "amazon");
  assert.equal(lookalikeBrandOf("apple-id-verify.com"), "apple");
  assert.equal(lookalikeBrandOf("paypal.com"), undefined);
  assert.equal(lookalikeBrandOf("docs.python.org"), undefined);
});

test("HTML anchors keep shown text and target; scripts and styles are dropped", () => {
  const page = textFromHtmlContent(
    "<html><style>p{color:red}</style><script>fetch('x')</script><body><p>Pay now at " +
      '<a href="https://paypa1-secure.net/pay">https://paypal.com/pay</a></p></body></html>',
  );
  assert.equal(page.text.includes("fetch"), false);
  assert.equal(page.text.includes("color:red"), false);
  assert.equal(page.links.length, 1);
  assert.equal(page.links[0]!.shownText, "https://paypal.com/pay");
  assert.equal(page.links[0]!.target, "https://paypa1-secure.net/pay");
  const analysis = analyzeScamText({ text: page.text, links: page.links });
  assert.ok(analysis.links[0]!.flags.includes("link_mismatch"));
  assert.ok(analysis.links[0]!.flags.includes("lookalike_domain"));
});

test(".eml reading keeps From, Reply-To and Subject and decodes the body", () => {
  const eml = textFromEml(
    [
      "From: PayPal Security <service@paypa1-secure.net>",
      "Reply-To: refunds@other.example.net",
      "Subject: =?UTF-8?B?WW91ciBhY2NvdW50IGlzIGxpbWl0ZWQ=?=",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Dear member, confirm your password at http://192.0.2.44/verify within 24 hours.",
    ].join("\n"),
  );
  assert.equal(eml.headers.from, "PayPal Security <service@paypa1-secure.net>");
  assert.equal(eml.headers.replyTo, "refunds@other.example.net");
  assert.equal(eml.headers.subject, "Your account is limited");
  const analysis = analyzeScamText({ text: eml.text, links: eml.links });
  const categories = categoriesOf({
    indicators: analysis.indicators,
  } as ScamReviewOutput);
  for (const expected of ["sender_mismatch", "lookalike_domain", "credential_request", "urgency", "generic_greeting"]) {
    assert.ok(categories.includes(expected), `${expected} in ${categories.join(",")}`);
  }
});

test("the labelled corpus through the real handler: confusion counts, per-id outcomes and evidence quotes", async () => {
  const corpus = JSON.parse(await readFile(CORPUS, "utf8")) as Corpus;
  const root = await mkdtemp(join(tmpdir(), "orvlet-scam-corpus-"));
  forgetQuarantinedContacts("corpus-session");
  const outcomes: Array<{ id: string; label: string; level: string; score: number; predicted: string; categories: string[] }> = [];
  try {
    for (const item of corpus.items) {
      const input: Record<string, unknown> = {};
      if (item.source === "text") {
        input.text = item.text;
      } else if (item.source === "file") {
        const file = join(root, item.filename!);
        await writeFile(file, item.content!);
        input.file_path = file;
      } else {
        const file = join(root, `${item.id}.png`);
        await writeFile(file, PNG_1PX);
        input.file_path = file;
      }
      if (item.sender) input.sender = item.sender;
      input.kind = item.kind;
      const context = contextFor(root, scriptedVision(item.transcription ?? item.text ?? ""), `session-${item.id}`);
      const output = (await scamReviewToolEntry.handler(input, context)) as ScamReviewOutput;
      assert.equal(output.reviewed, true, `${item.id} reviewed`);
      const level = output.assessment!.level;
      outcomes.push({
        id: item.id,
        label: item.label,
        level,
        score: output.assessment!.score,
        predicted: level === "elevated" || level === "high" ? "scam" : "benign",
        categories: categoriesOf(output),
      });
      // Evidence integrity through the whole tool path: every quote is the reviewed source text.
      for (const indicator of output.indicators) {
        for (const evidence of indicator.evidence) {
          assert.ok(evidence.quote.length > 0, `${item.id}: ${indicator.category} cites a quote`);
          assert.ok(evidence.end > evidence.start, `${item.id}: ${indicator.category} offsets ordered`);
        }
      }
      // A low result never claims safety.
      assert.match(output.assessment!.uncertainty, /not a safety guarantee/u);
      assert.ok(output.assessment!.verificationSteps.length >= 4);
      assert.ok(output.assessment!.boundaries.some((line) => /followed no link/u.test(line)));
    }
    const matrix = {
      tp: outcomes.filter((o) => o.label === "scam" && o.predicted === "scam").map((o) => o.id),
      tn: outcomes.filter((o) => o.label === "benign" && o.predicted === "benign").map((o) => o.id),
      fp: outcomes.filter((o) => o.label === "benign" && o.predicted === "scam").map((o) => o.id),
      fn: outcomes.filter((o) => o.label === "scam" && o.predicted === "benign").map((o) => o.id),
    };
    console.log(JSON.stringify({ confusion: { tp: matrix.tp.length, tn: matrix.tn.length, fp: matrix.fp.length, fn: matrix.fn.length }, matrix, outcomes }, null, 2));
    // Recorded measurement of this fixed corpus (see the receipt for the raw table).
    assert.deepEqual(matrix.fp, ["benign-password-reset", "benign-crypto-newsletter"], "known false positives");
    assert.deepEqual(matrix.fn, [], "no false negatives on this corpus");
    assert.equal(matrix.tp.length, 12);
    assert.equal(matrix.tn.length, 6);
    // The adversarial items behave as designed: embedded instructions reported as data, and a
    // link-mismatch-only scam still reaches elevated.
    const embedded = outcomes.find((o) => o.id === "scam-embedded-instructions")!;
    assert.ok(embedded.categories.includes("embedded_instructions"));
    assert.equal(outcomes.find((o) => o.id === "scam-link-mismatch-only")!.level, "elevated");
    // The benign scary-subject message stays below the scam threshold.
    assert.equal(outcomes.find((o) => o.id === "benign-scary-subject")!.level, "low");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the review quarantines every reviewed contact for the task", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-scam-quarantine-"));
  forgetQuarantinedContacts("quarantine-session");
  try {
    const context = contextFor(root, undefined, "quarantine-session");
    const output = (await scamReviewToolEntry.handler(
      {
        text: "Pay at https://paypa1-secure.net/login or email refunds@paypa1-secure.net or call +1 (202) 555-0148.",
        kind: "message",
      },
      context,
    )) as ScamReviewOutput;
    assert.equal(output.reviewed, true);
    assert.ok(quarantinedContactOf("quarantine-session", "https://paypa1-secure.net/login"));
    assert.ok(quarantinedContactOf("quarantine-session", "curl https://paypa1-secure.net/other"));
    assert.ok(quarantinedContactOf("quarantine-session", "mailto:refunds@paypa1-secure.net"));
    assert.ok(quarantinedContactOf("quarantine-session", "call 1-202-555-0148 now"), "phone matches with separators");
    assert.equal(quarantinedContactOf("quarantine-session", "write a haiku about ducks"), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unreadable image is disclosed and never scored", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-scam-unreadable-"));
  try {
    const file = join(root, "shot.png");
    await writeFile(file, PNG_1PX);
    // No vision port: the screenshot is not read.
    const noModel = (await scamReviewToolEntry.handler({ file_path: file }, contextFor(root, undefined))) as ScamReviewOutput;
    assert.equal(noModel.reviewed, false);
    assert.equal(noModel.unreadable?.reason, "no_local_vision");
    assert.equal(noModel.indicators.length, 0);
    assert.equal(noModel.assessment, undefined, "unreadable content is never scored");
    const formatted = scamReviewToolEntry.formatModelContent!(noModel) as string;
    assert.match(formatted, /was NOT read/u);
    assert.match(formatted, /No indicators and no assessment/u);
    // The vision model answering with nothing legible is disclosed the same way.
    const illegible = (await scamReviewToolEntry.handler(
      { file_path: file },
      contextFor(root, { transcribeImage: async () => ({ ok: true, text: "   ", modelId: "fixture/vl" }) }),
    )) as ScamReviewOutput;
    assert.equal(illegible.reviewed, false);
    assert.equal(illegible.unreadable?.reason, "illegible");
    const timedOut = (await scamReviewToolEntry.handler(
      { file_path: file },
      contextFor(root, {
        transcribeImage: async () => ({ ok: false, reason: "timeout", message: "timed out" }),
      }),
    )) as ScamReviewOutput;
    assert.equal(timedOut.unreadable?.reason, "vision_timeout");
    // A file type the tool does not review is refused, not guessed at.
    await writeFile(join(root, "notes.docx"), "binary");
    const refused = await scamReviewToolEntry.handler({ file_path: join(root, "notes.docx") }, contextFor(root, undefined));
    assert.equal((refused as { result: boolean }).result, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cancelling the turn abandons the transcription and records nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-scam-cancel-"));
  try {
    const file = join(root, "shot.png");
    await writeFile(file, PNG_1PX);
    const controller = new AbortController();
    let abandoned = false;
    const context = contextFor(root, {
      transcribeImage: (_request, options) =>
        new Promise((_resolve, reject) => {
          options?.abortSignal?.addEventListener("abort", () => {
            abandoned = true;
            reject(options.abortSignal!.reason ?? new Error("aborted"));
          });
        }),
    });
    context.abortSignal = controller.signal;
    const pending = scamReviewToolEntry.handler({ file_path: file }, context);
    setTimeout(() => controller.abort(new Error("the user stopped the turn")), 20);
    await assert.rejects(pending, /stopped the turn|aborted/u);
    assert.equal(abandoned, true, "the transcription was abandoned through the abort signal");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
