// `orvlet paper` (specs/latex-paper-workspace.md): a multi-file LaTeX paper workspace. Structural
// compile with diagnostics, local citation search, equation conversion, a backed-up single-span
// reference repair, coauthor review comments that round-trip through a review bundle, and voice
// editing from a recording. A light command: local files only and no agent runtime; only `dictate`
// runs a model (the user's Whisper checkpoint in a private loopback Orvlet Engine).
import { randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { searchCitations } from "@orvlet/shared/latex-paper-bibtex";
import {
  createPaperCommentAnchor,
  mergePaperReviewBundle,
  PaperCommentConflictError,
  resolvePaperCommentAnchor,
  type PaperComment,
  type PaperReviewBundle,
} from "@orvlet/shared/latex-paper-comments";
import { PaperDictationError, planPaperDictation } from "@orvlet/shared/latex-paper-dictation";
import { latexToMathml, unicodeMathToLatex } from "@orvlet/shared/latex-paper-math";
import type { PaperDiagnostic } from "@orvlet/shared/latex-paper-project";
import { PaperRepairError, planPaperRepair } from "@orvlet/shared/latex-paper-repair";
import { compilePaper, type PaperCompileResult, type RenderedReviewComment } from "@orvlet/shared/latex-paper-render";
import type { PaperTranscriber } from "./paper-dictation.js";
import {
  applyPaperSourceEdit,
  loadPaperProject,
  PaperStoreError,
  readCommentStore,
  readReviewBundle,
  sha256,
  updateCommentStore,
  writeBuildOutput,
  writeNewFile,
  type LoadedPaperProject,
} from "./paper-store.js";

const USAGE = `Usage:
  orvlet paper check [--root <file>] [--json]           Diagnostics for the multi-file paper
  orvlet paper build [--root <file>] [--out <dir>] [--json]
                                                        Structural compile to <out>/paper.html and compile-log.json
  orvlet paper cite search <query> [--limit n] [--json] Search the project's own .bib entries
  orvlet paper equation <expr> [--from latex|unicode] [--display]
                                                        LaTeX to MathML, or Unicode math to LaTeX
  orvlet paper repair <diagnostic-id> [--to <value>] [--apply] [--json]
                                                        Fix one broken reference, citation, figure or input
  orvlet paper comment add --file <f> --quote <text> --author <name> --body <text> [--occurrence n]
  orvlet paper comment reply <id> --author <name> --body <text>
  orvlet paper comment resolve|reopen <id> --author <name>
  orvlet paper comment list [--all] [--json]
  orvlet paper comment export <bundle.json> [--author <name>]
  orvlet paper comment import <bundle.json>
  orvlet paper dictate --file <f> --audio <recording> (--after <quote> | --replace <quote>)
         [--occurrence n] [--whisper <folder>] [--language <code>] [--apply] [--json]
                                                        Voice editing: transcribe a recording with local
                                                        Whisper and insert it after, or in place of, a quote
Options: --cwd <dir> (the paper's folder). State lives in .orvlet/paper/.

Exit codes: 0 success, 1 diagnostics with errors or a refused operation, 2 usage.
No TeX engine is run, nothing is fetched and nothing is uploaded; dictate opens no microphone.
`;

const EXIT_USAGE = 2;

export interface PaperCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  cwd: string;
  now?: () => Date;
  newId?: () => string;
  /** For `dictate`: the engine and settings lookup environment (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** For `dictate`: replaces the private-engine Whisper transcription (tests). */
  transcribe?: PaperTranscriber;
}

class UsageError extends Error {}

const OPTIONS = {
  root: { type: "string" },
  out: { type: "string" },
  json: { type: "boolean" },
  limit: { type: "string" },
  from: { type: "string" },
  display: { type: "boolean" },
  to: { type: "string" },
  apply: { type: "boolean" },
  file: { type: "string" },
  quote: { type: "string" },
  author: { type: "string" },
  body: { type: "string" },
  occurrence: { type: "string" },
  all: { type: "boolean" },
  audio: { type: "string" },
  after: { type: "string" },
  replace: { type: "string" },
  whisper: { type: "string" },
  language: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

function formatDiagnostic(diagnostic: PaperDiagnostic): string {
  const suggestion = diagnostic.suggestions?.length ? ` Did you mean: ${diagnostic.suggestions.join(", ")}?` : "";
  return `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}: ${diagnostic.severity} [${diagnostic.code}] ${diagnostic.message}${suggestion}\n    id: ${diagnostic.id}`;
}

function positiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/u.test(value) || Number(value) < 1) throw new UsageError(`--${name} must be a positive integer.`);
  return Number(value);
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === "") throw new UsageError(`--${name} is required.`);
  return value;
}

function renderComments(project: LoadedPaperProject, comments: readonly PaperComment[]): RenderedReviewComment[] {
  return comments.map((comment) => {
    const resolved = resolvePaperCommentAnchor(project.sources.files.get(comment.file), comment.anchor);
    return {
      id: comment.id,
      file: comment.file,
      line: resolved.line,
      anchorState: resolved.state,
      quote: comment.anchor.quote,
      author: comment.author,
      body: comment.body,
      status: comment.status,
      replies: comment.replies.map((reply) => ({ author: reply.author, body: reply.body })),
    };
  });
}

function hrefFor(outDirectory: string, projectDirectory: string, path: string): string {
  return relative(outDirectory, resolve(projectDirectory, path)).split(/[\\/]/u).map(encodeURIComponent).join("/");
}

async function compile(context: PaperCommandContext, values: { root?: string; out?: string }) {
  const outDirectory = resolve(context.cwd, values.out ?? "build");
  const project = await loadPaperProject(context.cwd, { ...(values.root ? { root: values.root } : {}), outDirectory });
  const store = await readCommentStore(context.cwd);
  const open = store.comments.filter((comment) => comment.status === "open");
  const result = compilePaper(project.sources, {
    assetHref: (path) => hrefFor(outDirectory, context.cwd, path),
    comments: renderComments(project, open),
  });
  return { project, result, outDirectory, comments: store.comments };
}

function compileLog(project: LoadedPaperProject, result: PaperCompileResult, generatedAt: Date) {
  return {
    object: "orvlet.paper-compile-log",
    version: 1,
    generatedAt: generatedAt.toISOString(),
    root: project.sources.root,
    files: [...result.analysis.texFiles, ...result.analysis.bibFiles].map((path) => ({ path, sha256: project.sha256.get(path) ?? sha256("") })),
    figures: result.analysis.figures.map((figure) => ({ written: figure.key, resolved: figure.resolved ?? null, file: figure.file, line: figure.line })),
    citationOrder: result.citationOrder,
    labels: Object.fromEntries([...result.labelNumbers].map(([key, value]) => [key, value])),
    stats: result.stats,
    errors: result.diagnostics.filter((item) => item.severity === "error").length,
    warnings: result.diagnostics.filter((item) => item.severity === "warning").length,
    diagnostics: result.diagnostics,
  };
}

async function runCheckOrBuild(context: PaperCommandContext, build: boolean, values: Record<string, unknown>): Promise<number> {
  const now = context.now?.() ?? new Date();
  const { project, result, outDirectory } = await compile(context, values as { root?: string; out?: string });
  const log = compileLog(project, result, now);
  let written: { html: string; log: string } | undefined;
  if (build) written = await writeBuildOutput(outDirectory, result.html, `${JSON.stringify(log, null, 2)}\n`);
  if (values.json) {
    context.stdout.write(`${JSON.stringify({ ...log, ...(written ? { output: written } : {}) }, null, 2)}\n`);
  } else {
    for (const diagnostic of result.diagnostics) context.stdout.write(`${formatDiagnostic(diagnostic)}\n`);
    const stats = result.stats;
    context.stdout.write(
      `Root ${project.sources.root}: ${stats.files} files, ${stats.figures} figures, ${stats.tables} tables, ${stats.equations} numbered equations, ${stats.citations} citations of ${stats.bibEntries} entries, ${log.errors} errors, ${log.warnings} warnings.\n`,
    );
    if (written) context.stdout.write(`Wrote ${written.html} and ${written.log}.\n`);
  }
  return log.errors > 0 ? 1 : 0;
}

async function runRepair(context: PaperCommandContext, id: string, values: Record<string, unknown>): Promise<number> {
  const { project, result } = await compile(context, values as { root?: string; out?: string });
  const plan = planPaperRepair(project.sources, result.analysis, id, values.to as string | undefined);
  if (!values.apply) {
    const preview = { applied: false, file: plan.file, line: plan.line, from: plan.oldText, to: plan.replacement, oldLine: plan.oldLine, newLine: plan.newLine };
    if (values.json) context.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
    else context.stdout.write(`${plan.file}:${plan.line}\n- ${plan.oldLine}\n+ ${plan.newLine}\nNothing was written. Run again with --apply to make this one edit.\n`);
    return 0;
  }
  const before = project.sources.files.get(plan.file) as string;
  const applied = await applyPaperSourceEdit(context.cwd, { file: plan.file, before, start: plan.start, end: plan.end, replacement: plan.replacement }, context.now?.() ?? new Date());
  const after = await compile(context, values as { root?: string; out?: string });
  const remaining = after.result.diagnostics.filter((item) => item.severity === "error");
  if (values.json) {
    context.stdout.write(`${JSON.stringify({ applied: true, file: plan.file, line: plan.line, from: plan.oldText, to: plan.replacement, ...applied, remainingErrors: remaining.map((item) => item.id) }, null, 2)}\n`);
  } else {
    context.stdout.write(`Repaired ${plan.file}:${plan.line}: "${plan.oldText}" -> "${plan.replacement}". Backup: ${applied.backup}.\n`);
    for (const diagnostic of remaining) context.stdout.write(`${formatDiagnostic(diagnostic)}\n`);
    context.stdout.write(`${remaining.length} errors remain.\n`);
  }
  return 0;
}

async function runDictate(context: PaperCommandContext, values: Record<string, unknown>): Promise<number> {
  const file = required(values.file as string | undefined, "file").replace(/^\.\//u, "");
  const audioOption = required(values.audio as string | undefined, "audio");
  const after = values.after as string | undefined;
  const replace = values.replace as string | undefined;
  if ((after === undefined) === (replace === undefined)) throw new UsageError("dictate needs exactly one of --after <quote> or --replace <quote>.");
  const quote = (after ?? replace) as string;
  if (quote === "") throw new UsageError("The quote is empty.");
  const occurrence = positiveInt(values.occurrence as string | undefined, "occurrence");
  const language = (values.language as string | undefined)?.trim();
  if (language !== undefined && !/^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/u.test(language)) throw new UsageError("--language must be a language code such as en.");
  const env = context.env ?? process.env;
  const project = await loadPaperProject(context.cwd, { outDirectory: resolve(context.cwd, "build"), ...(values.root ? { root: values.root as string } : {}) });
  const before = project.sources.files.get(file);
  if (before === undefined) throw new PaperStoreError(`${file} is not a LaTeX or BibTeX file of this project.`);
  if (project.sources.nonUtf8?.has(file)) {
    throw new PaperStoreError(`${file} is not valid UTF-8, so it cannot be rewritten without changing its other bytes; nothing was transcribed or written. Convert it to UTF-8 first.`);
  }
  // The quote is checked before the recording is transcribed, so a typo costs no model run.
  planPaperDictation(before, { mode: after !== undefined ? "after" : "replace", quote, ...(occurrence ? { occurrence } : {}), transcript: "x" });
  const dictation = await import("./paper-dictation.js");
  const audioPath = resolve(context.cwd, audioOption);
  await dictation.checkDictationAudio(audioPath);
  const whisperPath = dictation.resolveDictationWhisperPath(values.whisper as string | undefined, env);
  const transcribe = context.transcribe ?? dictation.transcribeWithPrivateEngine;
  let transcript: string;
  try {
    ({ text: transcript } = await transcribe({ audioPath, whisperPath, ...(language ? { language } : {}), env }));
  } catch (error) {
    throw dictation.transcriptionFailure(error);
  }
  const plan = planPaperDictation(before, { mode: after !== undefined ? "after" : "replace", quote, ...(occurrence ? { occurrence } : {}), transcript });
  const preview = { file, line: plan.line, transcript, inserted: plan.replacement, oldLine: plan.oldLine, newLine: plan.newLine };
  if (!values.apply) {
    if (values.json) context.stdout.write(`${JSON.stringify({ applied: false, ...preview }, null, 2)}\n`);
    else context.stdout.write(`Heard: ${transcript.trim()}\n${file}:${plan.line}\n- ${plan.oldLine}\n+ ${plan.newLine}\nNothing was written. Run again with --apply to make this one edit.\n`);
    return 0;
  }
  const applied = await applyPaperSourceEdit(context.cwd, { file, before, start: plan.start, end: plan.end, replacement: plan.replacement }, context.now?.() ?? new Date());
  const { result } = await compile(context, values as { root?: string; out?: string });
  const errors = result.diagnostics.filter((item) => item.severity === "error");
  if (values.json) {
    context.stdout.write(`${JSON.stringify({ applied: true, ...preview, ...applied, remainingErrors: errors.map((item) => item.id) }, null, 2)}\n`);
  } else {
    context.stdout.write(`Heard: ${transcript.trim()}\nEdited ${file}:${plan.line}. Backup: ${applied.backup}.\n${errors.length} errors in the paper.\n`);
  }
  return 0;
}

async function runComment(context: PaperCommandContext, positionals: string[], values: Record<string, unknown>): Promise<number> {
  const [action, target] = positionals;
  const now = (context.now?.() ?? new Date()).toISOString();
  const newId = context.newId ?? randomUUID;
  const findIn = (comments: PaperComment[], id: string | undefined) => {
    const comment = comments.find((item) => item.id === id);
    if (!comment) throw new PaperStoreError(`No comment ${id ?? "(missing id)"}.`);
    return comment;
  };
  switch (action) {
    case "add": {
      const file = required(values.file as string | undefined, "file").replace(/^\.\//u, "");
      const author = required(values.author as string | undefined, "author").trim();
      const body = required(values.body as string | undefined, "body");
      const quote = required(values.quote as string | undefined, "quote");
      const project = await loadPaperProject(context.cwd, { outDirectory: resolve(context.cwd, "build"), ...(values.root ? { root: values.root as string } : {}) });
      const text = project.sources.files.get(file);
      if (text === undefined) throw new PaperStoreError(`${file} is not a LaTeX or BibTeX file of this project.`);
      let anchor;
      try {
        anchor = createPaperCommentAnchor(text, quote, positiveInt(values.occurrence as string | undefined, "occurrence"));
      } catch (error) {
        throw new PaperStoreError(`${file}: ${(error as Error).message}`);
      }
      const comment: PaperComment = { id: newId(), file, anchor, author, body, createdAt: now, status: "open", statusChangedAt: now, statusChangedBy: author, replies: [] };
      await updateCommentStore(context.cwd, (store) => ({ store: { ...store, comments: [...store.comments, comment] }, result: undefined }));
      context.stdout.write(values.json ? `${JSON.stringify(comment, null, 2)}\n` : `Added comment ${comment.id} on ${file}:${anchor.line}.\n`);
      return 0;
    }
    case "reply":
    case "resolve":
    case "reopen": {
      const author = required(values.author as string | undefined, "author").trim();
      const body = action === "reply" ? required(values.body as string | undefined, "body") : undefined;
      const updated = await updateCommentStore(context.cwd, (store) => {
        const comments = store.comments.map((item) => ({ ...item, replies: [...item.replies] }));
        const comment = findIn(comments, target);
        if (action === "reply") comment.replies.push({ id: newId(), author, body: body as string, createdAt: now });
        else {
          const status = action === "resolve" ? "resolved" : "open";
          if (comment.status === status) throw new PaperStoreError(`Comment ${comment.id} is already ${status}.`);
          comment.status = status;
          comment.statusChangedAt = now;
          comment.statusChangedBy = author;
        }
        return { store: { ...store, comments }, result: comment };
      });
      context.stdout.write(values.json ? `${JSON.stringify(updated, null, 2)}\n` : `Comment ${updated.id}: ${action === "reply" ? `${updated.replies.length} replies` : updated.status}.\n`);
      return 0;
    }
    case "list": {
      const project = await loadPaperProject(context.cwd, { outDirectory: resolve(context.cwd, "build"), ...(values.root ? { root: values.root as string } : {}) });
      const store = await readCommentStore(context.cwd);
      const shown = values.all ? store.comments : store.comments.filter((comment) => comment.status === "open");
      const rendered = renderComments(project, shown);
      if (values.json) {
        context.stdout.write(`${JSON.stringify(rendered, null, 2)}\n`);
        return 0;
      }
      for (const comment of rendered) {
        context.stdout.write(`${comment.id} [${comment.status}] ${comment.file}:${comment.line} (${comment.anchorState}) ${comment.author}: ${comment.body}\n    > ${comment.quote}\n`);
        for (const reply of comment.replies) context.stdout.write(`    ${reply.author}: ${reply.body}\n`);
      }
      context.stdout.write(`${rendered.length} comments.\n`);
      return 0;
    }
    case "export": {
      if (!target) throw new UsageError("comment export needs a bundle path.");
      const project = await loadPaperProject(context.cwd, { outDirectory: resolve(context.cwd, "build"), ...(values.root ? { root: values.root as string } : {}) });
      const store = await readCommentStore(context.cwd);
      const files = Object.fromEntries([...new Set(store.comments.map((comment) => comment.file))].filter((file) => project.sources.files.has(file)).map((file) => [file, project.sha256.get(file) as string]));
      const bundle: PaperReviewBundle = { object: "orvlet.paper-review-bundle", version: 1, exportedAt: now, exportedBy: ((values.author as string | undefined) ?? "").trim(), files, comments: store.comments };
      const path = resolve(context.cwd, target);
      await writeNewFile(path, `${JSON.stringify(bundle, null, 2)}\n`);
      context.stdout.write(`Exported ${bundle.comments.length} comments to ${path}.\n`);
      return 0;
    }
    case "import": {
      if (!target) throw new UsageError("comment import needs a bundle path.");
      const bundle = await readReviewBundle(resolve(context.cwd, target));
      const merged = await updateCommentStore(context.cwd, (store) => {
        const result = mergePaperReviewBundle(store, bundle);
        return { store: result.store, result };
      });
      const summary = { added: merged.added, updated: merged.updated, unchanged: merged.unchanged };
      context.stdout.write(values.json ? `${JSON.stringify(summary)}\n` : `Imported: ${summary.added} added, ${summary.updated} updated, ${summary.unchanged} unchanged.\n`);
      return 0;
    }
    default:
      throw new UsageError(`Unknown comment action ${JSON.stringify(action ?? "")}.`);
  }
}

export async function runPaperCommand(context: PaperCommandContext): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...context.argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    context.stderr.write(`${(error as Error).message}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { values, positionals } = parsed;
  const [subcommand, ...rest] = positionals;
  if (values.help || !subcommand || subcommand === "help") {
    (values.help || subcommand === "help" ? context.stdout : context.stderr).write(USAGE);
    return values.help || subcommand === "help" ? 0 : EXIT_USAGE;
  }
  try {
    switch (subcommand) {
      case "check":
        return await runCheckOrBuild(context, false, values);
      case "build":
        return await runCheckOrBuild(context, true, values);
      case "cite": {
        if (rest[0] !== "search" || rest.length < 2) throw new UsageError("Use: orvlet paper cite search <query>.");
        const { result } = await compile(context, values);
        const results = searchCitations(result.analysis.entries, rest.slice(1).join(" "), positiveInt(values.limit, "limit") ?? 10);
        if (values.json) context.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
        else {
          for (const item of results) context.stdout.write(`${item.cite}  ${item.authors.join(", ")} (${item.year || "n.d."}) ${item.title}  [score ${item.score}]\n`);
          context.stdout.write(`${results.length} matches in ${result.analysis.entries.length} entries.\n`);
        }
        return results.length > 0 ? 0 : 1;
      }
      case "equation": {
        const expression = rest.join(" ");
        if (!expression) throw new UsageError("equation needs an expression.");
        const from = values.from ?? "latex";
        if (from === "unicode") {
          const latex = unicodeMathToLatex(expression);
          context.stdout.write(values.json ? `${JSON.stringify({ latex })}\n` : `${latex}\n`);
          return 0;
        }
        if (from !== "latex") throw new UsageError("--from must be latex or unicode.");
        const converted = latexToMathml(expression, { display: values.display === true });
        if (values.json) context.stdout.write(`${JSON.stringify(converted, null, 2)}\n`);
        else {
          context.stdout.write(`${converted.mathml}\n`);
          if (converted.unknownCommands.length > 0) context.stderr.write(`Unknown math commands: ${converted.unknownCommands.map((name) => `\\${name}`).join(", ")}.\n`);
        }
        return converted.unknownCommands.length > 0 ? 1 : 0;
      }
      case "repair": {
        if (!rest[0]) throw new UsageError("repair needs a diagnostic id from orvlet paper check.");
        return await runRepair(context, rest[0], values);
      }
      case "comment":
        return await runComment(context, rest, values);
      case "dictate":
        return await runDictate(context, values);
      default:
        throw new UsageError(`Unknown paper command ${JSON.stringify(subcommand)}.`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      context.stderr.write(`${error.message}\n${USAGE}`);
      return EXIT_USAGE;
    }
    if (error instanceof PaperStoreError || error instanceof PaperRepairError || error instanceof PaperCommentConflictError || error instanceof PaperDictationError) {
      context.stderr.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}
