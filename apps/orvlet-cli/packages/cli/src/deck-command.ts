// `orvlet deck` (specs/document-reading.md, "Template-preserving revisions"): inspect a PowerPoint
// reference the user selects and write an editable revision built from its own masters and layouts.
// Local files only: no network, no font download, no agent runtime, no Python. The reference is never
// written; the revision is written atomically to a new file.
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { OfficeArchive, OfficeDocumentError } from "@orvlet/shared/office-archive";
import { inspectPptxTemplate } from "@orvlet/shared/pptx-template-inspection";
import { listInstalledFontFamilies, revisePptxFile } from "@orvlet/shared/pptx-template-node";
import {
  PPTX_REVISION_MAX_IMAGE_BYTES,
  PptxRevisionError,
  type PptxImageInput,
  type PptxPlaceholderFill,
  type PptxRevisionRequest,
} from "@orvlet/shared/pptx-template-writer";

const USAGE = `Usage:
  orvlet deck inspect <reference.pptx> [--json]
  orvlet deck revise <reference.pptx> --plan <plan.json> --out <revision.pptx> [--overwrite]
      [--no-font-check] [--json]

inspect lists the reference's masters, layouts (with placeholder types and indexes), themes, fonts,
notes, media, charts, external links and parts that cannot be edited.
revise writes a new deck from the reference's own masters and layouts. The plan is JSON:
  { "newSlides": [{ "master": "...", "layout": "...", "fills": [{ "type": "title", "paragraphs": ["..."] }],
                    "picture": { "placeholder": { "type": "pic" }, "image": { "path": "figure.png",
                    "description": "..." }, "source": "..." }, "notes": ["..."] }],
    "figureUpdates": [{ "slide": 3, "shapeName": "...", "image": { "path": "...", "description": "..." }, "source": "..." }],
    "chartUpdates": [{ "slide": 3, "shapeName": "...", "categories": ["..."], "series": [{ "name": "...", "values": [1] }], "source": "..." }],
    "textUpdates": [{ "slide": 2, "shapeName": "...", "paragraphs": ["..."] }],
    "removeSlides": [1] }
Image paths are relative to the plan file. Fonts are checked against the fonts installed here and
missing ones are reported, never downloaded. External links are kept and never fetched.
`;

export interface DeckCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal?: AbortSignal;
}

const MAX_PLAN_BYTES = 1024 * 1024;

interface ImageReference {
  path?: unknown;
  description?: unknown;
}

async function loadImage(reference: ImageReference | undefined, base: string): Promise<PptxImageInput> {
  if (!reference || typeof reference.path !== "string" || !reference.path) throw new PptxRevisionError("Every image needs a path.");
  if (typeof reference.description !== "string" || !reference.description.trim()) throw new PptxRevisionError("Every image needs a description (its alternative text).");
  const path = isAbsolute(reference.path) ? reference.path : resolve(base, reference.path);
  const info = await stat(path);
  if (!info.isFile() || info.size > PPTX_REVISION_MAX_IMAGE_BYTES) throw new PptxRevisionError(`${reference.path} must be a regular image file of at most 20 MiB.`);
  return { bytes: await readFile(path), description: reference.description };
}

/** Reads a plan file and resolves its image paths into bytes. */
export async function loadDeckPlan(planPath: string): Promise<PptxRevisionRequest> {
  const info = await stat(planPath);
  if (!info.isFile() || info.size > MAX_PLAN_BYTES) throw new PptxRevisionError("The plan must be a JSON file of at most 1 MiB.");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readFile(planPath, "utf8")) as Record<string, unknown>;
  } catch {
    throw new PptxRevisionError("The plan is not valid JSON.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PptxRevisionError("The plan must be a JSON object.");
  const base = dirname(resolve(planPath));
  const list = (key: string): Array<Record<string, unknown>> => {
    const value = raw[key];
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new PptxRevisionError(`"${key}" must be a list.`);
    return value as Array<Record<string, unknown>>;
  };
  const request: PptxRevisionRequest = {};
  const newSlides = list("newSlides");
  if (newSlides.length > 0) {
    request.newSlides = await Promise.all(
      newSlides.map(async (slide) => {
        const picture = slide.picture as { placeholder?: unknown; image?: ImageReference; source?: unknown } | undefined;
        return {
          master: String(slide.master ?? ""),
          layout: String(slide.layout ?? ""),
          fills: (Array.isArray(slide.fills) ? slide.fills : []).map((fill: { type?: unknown; index?: unknown; paragraphs?: unknown }): PptxPlaceholderFill => ({
            ...(fill.type !== undefined ? { type: String(fill.type) } : {}),
            ...(fill.index !== undefined ? { index: String(fill.index) } : {}),
            paragraphs: (Array.isArray(fill.paragraphs) ? fill.paragraphs : []).map(String),
          })),
          ...(Array.isArray(slide.notes) ? { notes: slide.notes.map(String) } : {}),
          ...(picture
            ? {
                picture: {
                  placeholder: (picture.placeholder ?? {}) as { type?: string; index?: string },
                  image: await loadImage(picture.image, base),
                  source: String(picture.source ?? ""),
                },
              }
            : {}),
        };
      }),
    );
    for (const slide of request.newSlides) {
      if (slide.picture && !slide.picture.source.trim()) throw new PptxRevisionError("A new slide's picture needs a source.");
    }
  }
  const figures = list("figureUpdates");
  if (figures.length > 0) {
    request.figureUpdates = await Promise.all(
      figures.map(async (item) => ({
        slide: Number(item.slide),
        shapeName: String(item.shapeName ?? ""),
        image: await loadImage(item.image as ImageReference | undefined, base),
        source: String(item.source ?? ""),
      })),
    );
  }
  const charts = list("chartUpdates");
  if (charts.length > 0) {
    request.chartUpdates = charts.map((item) => ({
      slide: Number(item.slide),
      shapeName: String(item.shapeName ?? ""),
      categories: (Array.isArray(item.categories) ? item.categories : []).map(String),
      series: (Array.isArray(item.series) ? item.series : []).map((series: { name?: unknown; values?: unknown }) => ({
        name: String(series.name ?? ""),
        values: (Array.isArray(series.values) ? series.values : []).map(Number),
      })),
      source: String(item.source ?? ""),
    }));
  }
  const texts = list("textUpdates");
  if (texts.length > 0) {
    request.textUpdates = texts.map((item) => ({
      slide: Number(item.slide),
      shapeName: String(item.shapeName ?? ""),
      paragraphs: (Array.isArray(item.paragraphs) ? item.paragraphs : []).map(String),
    }));
  }
  if (raw.removeSlides !== undefined) {
    if (!Array.isArray(raw.removeSlides)) throw new PptxRevisionError('"removeSlides" must be a list of slide numbers.');
    request.removeSlides = raw.removeSlides.map(Number);
  }
  return request;
}

export async function runDeckCommand(context: DeckCommandContext): Promise<number> {
  const [action, ...rest] = context.argv;
  if (!action || action === "--help" || action === "-h") {
    context.stdout.write(USAGE);
    return action ? 0 : 1;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      options: {
        json: { type: "boolean" },
        plan: { type: "string" },
        out: { type: "string" },
        overwrite: { type: "boolean" },
        "no-font-check": { type: "boolean" },
      },
      allowPositionals: true,
    });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;
  const reference = positionals[0] ? resolve(context.cwd, positionals[0]) : "";
  try {
    if (action === "inspect") {
      if (!reference) throw new PptxRevisionError("inspect needs a reference .pptx file.");
      const info = await stat(reference);
      if (!info.isFile()) throw new PptxRevisionError("The reference is not a regular file.");
      const inspection = inspectPptxTemplate(new OfficeArchive(await readFile(reference)));
      if (values.json) {
        context.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`);
        return 0;
      }
      const lines = [`${inspection.slideCount} slide(s), ${inspection.notesSlideCount} with notes, ${inspection.masters.length} master(s)`];
      for (const master of inspection.masters) {
        const theme = master.theme ? ` theme "${master.theme.name}" (headings ${master.theme.majorFont || "?"}, body ${master.theme.minorFont || "?"})` : "";
        lines.push(`Master "${master.name || master.theme?.name || ""}"${theme}`);
        for (const layout of master.layouts) {
          lines.push(`  Layout "${layout.name}": ${layout.placeholders.map((ph) => `${ph.type}${ph.index ? `#${ph.index}` : ""}`).join(", ") || "no placeholders"}`);
        }
      }
      lines.push(`Fonts: ${inspection.typefaces.join(", ") || "none named"}`);
      for (const item of inspection.unsupported) lines.push(`Not editable: ${item.part} (${item.reason})`);
      context.stdout.write(`${lines.join("\n")}\n`);
      return 0;
    }
    if (action === "revise") {
      if (!reference || !values.plan || !values.out) throw new PptxRevisionError("revise needs <reference.pptx> --plan <plan.json> --out <revision.pptx>.");
      const request = await loadDeckPlan(resolve(context.cwd, values.plan));
      const availableFonts = values["no-font-check"] ? undefined : await listInstalledFontFamilies();
      const result = await revisePptxFile({
        source: reference,
        output: resolve(context.cwd, values.out),
        request,
        ...(availableFonts ? { availableFonts } : {}),
        overwrite: values.overwrite === true,
        ...(context.signal ? { signal: context.signal } : {}),
      });
      if (values.json) {
        context.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }
      const report = result.report;
      const lines = [
        `Wrote ${result.output} (${report.slideCount} slides; ${report.addedSlides.length} added, ${report.removedSlides.length} removed).`,
        ...report.addedSlides.map((slide) => `  Slide ${slide.position}: layout "${slide.layout}" of master "${slide.master}"`),
        ...report.provenance.map((item) => `  Slide ${item.slide} ${item.kind} "${item.shapeName}" updated from ${item.source}`),
        `Parts: ${report.changedParts.length} changed, ${report.addedParts.length} added, ${report.removedParts.length} removed, ${report.unchangedParts} copied unchanged.`,
        report.fonts.checked
          ? report.fonts.missing.length > 0
            ? `Fonts not installed here (the presentation app substitutes them): ${report.fonts.missing.join(", ")}`
            : `All ${report.fonts.used.length} named fonts are installed here.`
          : "Fonts were not checked.",
        ...report.unsupported.map((item) => `Copied but not edited: ${item.part} (${item.reason})`),
        ...report.warnings.filter((warning) => !warning.startsWith("Fonts not installed")).map((warning) => `Note: ${warning}`),
      ];
      context.stdout.write(`${lines.join("\n")}\n`);
      return 0;
    }
    context.stderr.write(`Unknown deck action "${action}".\n${USAGE}`);
    return 1;
  } catch (error) {
    if (error instanceof PptxRevisionError || error instanceof OfficeDocumentError) {
      context.stderr.write(`${error.message}\n`);
      return 2;
    }
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") {
      context.stderr.write(`File not found: ${(error as { path?: string }).path ?? ""}\n`);
      return 2;
    }
    throw error;
  }
}
