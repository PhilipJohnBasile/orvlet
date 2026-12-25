// `orvlet routing escalation` (row 1717; specs/escalation-classifier.md): label the local routing
// decisions, pre-register the evaluation rule, train the escalation classifier on the training
// split, evaluate it once in the shadow arm against the current router on the held-out split, and
// promote it only when it beats the router on the registered metric. A light command: no runtime,
// provider or network. Every file stays in the local escalation folder.
import { parseArgs } from "node:util";
import {
  EscalationClassifierError,
  escalationRegistrationSchema,
  escalationSplit,
  labeledDecisions,
  type EscalationRegistration,
} from "@orvlet/shared/escalation-classifier";
import { createEscalationStore, defaultEscalationDir } from "@orvlet/shared/escalation-classifier-node";

export interface RoutingEscalationCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  now?: () => number;
}

const USAGE = `Usage:
  orvlet routing escalation status [--json]       The study: decisions, labels, registration, classifier, evaluation, promotion
  orvlet routing escalation decisions [--json]    Logged routing decisions (numbers only) and their labels
  orvlet routing escalation label <decision-id> --needs-escalation yes|no [--note <text>]
                                                  Label a decision: did it need the stronger model?
  orvlet routing escalation register [--fp-weight <n>] [--fn-weight <n>] [--holdout <0.1-0.5>]
                                     [--seed <n>] [--threshold <0-1>] [--min-train <n>] [--min-holdout <n>]
                                                  Pre-register the evaluation rule before training
  orvlet routing escalation train                 Train the classifier on the training split only
  orvlet routing escalation evaluate              One shadow evaluation against the current router (held-out split)
  orvlet routing escalation promote               Promote only if the evaluation beat the router

Decisions are logged while predictive routing is on. Files: ${"<data>"}/.orvlet/routing/escalation/. Nothing is sent anywhere.
`;

function number(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new EscalationClassifierError(`${value} is not a number.`);
  return parsed;
}

export async function runRoutingEscalationCommand(context: RoutingEscalationCommandContext): Promise<number> {
  const [subcommand, ...rest] = context.argv;
  const out = (text: string) => context.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  const store = createEscalationStore(defaultEscalationDir(context.env));
  const now = context.now ?? Date.now;
  try {
    switch (subcommand) {
      case "status": {
        const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } }, strict: true });
        const [decisions, labels, registration, artifact, evaluation, promotion] = await Promise.all([
          store.readDecisions(),
          store.readLabels(),
          store.readRegistration(),
          store.readArtifact(),
          store.readEvaluation(),
          store.readPromotion(),
        ]);
        const labeled = labeledDecisions(decisions, labels);
        const status = {
          folder: store.dir,
          decisions: decisions.length,
          labeled: labeled.length,
          registration: registration ? { hash: registration.hash, ...registration.registration } : null,
          classifier: artifact ? { hash: artifact.hash, trainedOn: artifact.artifact.trainedOn.examples, positives: artifact.artifact.trainedOn.positives } : null,
          evaluation: evaluation ? { hash: evaluation.hash, ...evaluation.evaluation, holdoutIds: undefined } : null,
          promoted: Boolean(promotion && artifact && promotion.artifactHash === artifact.hash),
        };
        if (values.json) {
          out(JSON.stringify(status, null, 2));
          return 0;
        }
        out(`Folder: ${status.folder}`);
        out(`Decisions: ${status.decisions} (${status.labeled} labeled)`);
        out(registration ? `Registration: ${registration.hash.slice(0, 12)} (fp ${registration.registration.falsePositiveWeight}, fn ${registration.registration.falseNegativeWeight}, holdout ${registration.registration.holdoutFraction}, threshold ${registration.registration.threshold})` : "Registration: none");
        out(artifact ? `Classifier: ${artifact.hash.slice(0, 12)}, trained on ${artifact.artifact.trainedOn.examples} decisions` : "Classifier: none");
        out(evaluation ? `Evaluation (shadow, ${evaluation.evaluation.holdoutExamples} held out): classifier cost ${evaluation.evaluation.classifier.cost}, router cost ${evaluation.evaluation.router.cost}. ${evaluation.evaluation.reason}` : "Evaluation: none");
        out(`Promoted: ${status.promoted ? "yes" : "no"}`);
        return 0;
      }
      case "decisions": {
        const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } }, strict: true });
        const decisions = await store.readDecisions();
        const labels = labeledDecisions(decisions, await store.readLabels());
        const labelOf = new Map(labels.map((item) => [item.decision.id, item.label.needsEscalation]));
        const registration = (await store.readRegistration())?.registration;
        const rows = decisions.map((decision) => ({
          id: decision.id,
          at: new Date(decision.at).toISOString(),
          routerEscalated: decision.routerEscalated,
          routerModel: `${decision.routerModel.providerId}/${decision.routerModel.modelId}`,
          ...(decision.shadow ? { classifierEscalate: decision.shadow.escalate, probability: Number(decision.shadow.probability.toFixed(3)) } : {}),
          ...(labelOf.has(decision.id) ? { needsEscalation: labelOf.get(decision.id) } : {}),
          ...(registration ? { split: escalationSplit(decision.id, registration) } : {}),
        }));
        if (values.json) out(JSON.stringify(rows, null, 2));
        else for (const row of rows) out(`${row.id}  ${row.at}  router ${row.routerEscalated ? "escalated" : "stayed"}  label ${"needsEscalation" in row ? (row.needsEscalation ? "yes" : "no") : "-"}${"split" in row ? `  ${row.split}` : ""}`);
        return 0;
      }
      case "label": {
        const { values, positionals } = parseArgs({
          args: rest,
          options: { "needs-escalation": { type: "string" }, note: { type: "string" } },
          allowPositionals: true,
          strict: true,
        });
        const id = positionals[0];
        const answer = values["needs-escalation"];
        if (!id || (answer !== "yes" && answer !== "no")) {
          context.stderr.write("label needs a decision id and --needs-escalation yes|no\n");
          return 2;
        }
        if (!(await store.readDecisions()).some((decision) => decision.id === id)) {
          context.stderr.write(`No logged routing decision has the id ${id}.\n`);
          return 1;
        }
        await store.appendLabel({ decisionId: id, needsEscalation: answer === "yes", at: now(), ...(values.note ? { note: values.note.slice(0, 300) } : {}) });
        out(`Labeled ${id}: ${answer === "yes" ? "needed the stronger model" : "the task's model was enough"}.`);
        return 0;
      }
      case "register": {
        const { values } = parseArgs({
          args: rest,
          options: {
            "fp-weight": { type: "string" },
            "fn-weight": { type: "string" },
            holdout: { type: "string" },
            seed: { type: "string" },
            threshold: { type: "string" },
            "min-train": { type: "string" },
            "min-holdout": { type: "string" },
          },
          strict: true,
        });
        const registration: EscalationRegistration = escalationRegistrationSchema.parse({
          version: 1,
          registeredAt: now(),
          metric: "weighted-error-cost",
          falsePositiveWeight: number(values["fp-weight"], 1),
          falseNegativeWeight: number(values["fn-weight"], 1),
          holdoutFraction: number(values.holdout, 0.3),
          seed: number(values.seed, 20261024),
          threshold: number(values.threshold, 0.5),
          minTrainExamples: number(values["min-train"], 20),
          minHoldoutExamples: number(values["min-holdout"], 10),
          decision: "promote only if the classifier's held-out weighted error cost is strictly lower than the current router's",
        });
        const { hash } = await store.register(registration);
        out(`Registered ${hash}. Train a classifier next; this rule cannot change once one exists.`);
        return 0;
      }
      case "train": {
        const { artifact, hash } = await store.train(now());
        out(`Trained ${hash} on ${artifact.trainedOn.examples} labeled decisions (${artifact.trainedOn.positives} needed escalation). It only records what it would do until it is evaluated and promoted.`);
        return 0;
      }
      case "evaluate": {
        const { evaluation } = await store.evaluate(now());
        out(
          `Shadow evaluation on ${evaluation.holdoutExamples} held-out decisions: classifier tp ${evaluation.classifier.tp} fp ${evaluation.classifier.fp} fn ${evaluation.classifier.fn} tn ${evaluation.classifier.tn}, cost ${evaluation.classifier.cost}; current router tp ${evaluation.router.tp} fp ${evaluation.router.fp} fn ${evaluation.router.fn} tn ${evaluation.router.tn}, cost ${evaluation.router.cost}. ${evaluation.reason}`,
        );
        return 0;
      }
      case "promote": {
        const promotion = await store.promote(now());
        out(`Promoted ${promotion.artifactHash}. New tasks' first turns follow its escalation advice among the router's own candidates; a manual pick still wins.`);
        return 0;
      }
      default:
        (subcommand === undefined || subcommand === "help" || subcommand === "--help" ? context.stdout : context.stderr).write(USAGE);
        return subcommand === undefined || subcommand === "help" || subcommand === "--help" ? 0 : 2;
    }
  } catch (error) {
    if (error instanceof EscalationClassifierError) {
      context.stderr.write(`${error.message}\n`);
      return 1;
    }
    if (error instanceof Error && (error.name === "ZodError" || error.name.startsWith("ERR_PARSE_ARGS") || "code" in error)) {
      context.stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }
}
