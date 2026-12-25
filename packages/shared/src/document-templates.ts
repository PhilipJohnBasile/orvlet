/**
 * Document templates (specs/document-template-gallery.md): the built-in gallery, the user's own
 * templates and the prompt that asks the agent to create the file with the CreateDocument tool
 * (specs/document-skills.md). Pure; nothing here writes a file.
 */
import { z } from "zod";

export const DOCUMENT_TEMPLATE_FORMATS = ["docx", "pptx", "xlsx", "pdf"] as const;
export type DocumentTemplateFormat = (typeof DOCUMENT_TEMPLATE_FORMATS)[number];

export const DOCUMENT_TEMPLATE_FORMAT_LABELS: Record<DocumentTemplateFormat, string> = {
  docx: "Word document",
  pptx: "PowerPoint deck",
  xlsx: "Excel workbook",
  pdf: "PDF",
};

export const MAX_CUSTOM_DOCUMENT_TEMPLATES = 50;
export const DOCUMENT_TEMPLATE_TITLE_MAX = 80;
export const DOCUMENT_TEMPLATE_INSTRUCTIONS_MAX = 4000;
export const DOCUMENT_TEMPLATE_TOPIC_MAX = 4000;

export const customDocumentTemplateSchema = z.strictObject({
  id: z.string().regex(/^custom-[a-z0-9-]{1,64}$/u),
  title: z.string().trim().min(1).max(DOCUMENT_TEMPLATE_TITLE_MAX),
  format: z.enum(DOCUMENT_TEMPLATE_FORMATS),
  instructions: z.string().trim().min(1).max(DOCUMENT_TEMPLATE_INSTRUCTIONS_MAX),
});
export type CustomDocumentTemplate = z.infer<typeof customDocumentTemplateSchema>;

export const customDocumentTemplatesSchema = z.array(customDocumentTemplateSchema).max(MAX_CUSTOM_DOCUMENT_TEMPLATES);

export interface DocumentTemplate {
  id: string;
  title: string;
  format: DocumentTemplateFormat;
  description: string;
  /** What the document contains, in the words the agent receives. */
  instructions: string;
  builtIn: boolean;
}

export const BUILT_IN_DOCUMENT_TEMPLATES: readonly DocumentTemplate[] = [
  {
    id: "memo",
    title: "Memo",
    format: "docx",
    description: "A one- or two-page internal memo.",
    instructions:
      "A memo: a To / From / Date / Subject block at the top, then the sections Purpose, Background, Recommendation and Next steps. Keep it under two pages.",
    builtIn: true,
  },
  {
    id: "meeting-notes",
    title: "Meeting notes",
    format: "docx",
    description: "Attendees, agenda, decisions and action items.",
    instructions:
      "Meeting notes: title with the meeting name and date, then Attendees, Agenda, Discussion, Decisions, and an Action items table with the columns Owner, Action and Due date.",
    builtIn: true,
  },
  {
    id: "project-brief",
    title: "Project brief",
    format: "docx",
    description: "Goals, scope, milestones and risks of a project.",
    instructions:
      "A project brief: Summary, Goals, Scope (in scope and out of scope lists), a Milestones table (Milestone, Date, Owner), Risks with mitigations, and Stakeholders.",
    builtIn: true,
  },
  {
    id: "report",
    title: "Report",
    format: "pdf",
    description: "A structured report with an executive summary.",
    instructions:
      "A report: title, Executive summary, Findings (one subsection per finding), Recommendations as a numbered list, and an Appendix for supporting details.",
    builtIn: true,
  },
  {
    id: "status-deck",
    title: "Status update",
    format: "pptx",
    description: "A short project status deck.",
    instructions:
      "A status update deck of 5 to 7 slides: title slide, Highlights, Progress against plan (a table with Workstream, Status, Notes), Risks and blockers, Decisions needed, Next steps. Put talking points in the speaker notes.",
    builtIn: true,
  },
  {
    id: "pitch-deck",
    title: "Pitch deck",
    format: "pptx",
    description: "Problem, solution, market and the ask.",
    instructions:
      "A pitch deck of about 10 slides: Title, Problem, Solution, Market, Product, Business model, Traction, Competition, Team, The ask. One idea per slide, short bullets, speaker notes for each slide.",
    builtIn: true,
  },
  {
    id: "budget",
    title: "Budget",
    format: "xlsx",
    description: "Planned versus actual spending with totals.",
    instructions:
      "A budget workbook: a Budget sheet with the columns Category, Item, Planned, Actual and Difference (Difference as a formula =Actual-Planned for each row) and a totals row using SUM formulas, and a Summary sheet with the total per category.",
    builtIn: true,
  },
  {
    id: "tracker",
    title: "Project tracker",
    format: "xlsx",
    description: "Tasks with owners, status and due dates.",
    instructions:
      "A project tracker workbook: a Tasks sheet with the columns ID, Task, Owner, Status (Not started, In progress, Blocked, Done), Start, Due and Notes, with a header row and example rows only if the topic gives real tasks.",
    builtIn: true,
  },
];

export function listDocumentTemplates(custom: readonly CustomDocumentTemplate[] | undefined): DocumentTemplate[] {
  const own = customDocumentTemplatesSchema.safeParse(custom ?? []);
  return [
    ...BUILT_IN_DOCUMENT_TEMPLATES,
    ...(own.success ? own.data : []).map((template) => ({
      ...template,
      description: "Your template",
      builtIn: false,
    })),
  ];
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 48) || "document"
  );
}

/** The default relative file name for a template: `<slug>.<ext>`. Pure. */
export function defaultTemplateFileName(template: Pick<DocumentTemplate, "title" | "format">): string {
  return `${slug(template.title)}.${template.format}`;
}

export type TemplateFileNameResult = { ok: true; fileName: string } | { ok: false; problem: string };

/**
 * A relative path inside the project with the template's extension. Absolute paths, `..` segments
 * and control characters are refused; the extension is added when missing. Pure.
 */
export function normalizeTemplateFileName(value: string, format: DocumentTemplateFormat): TemplateFileNameResult {
  let name = value.trim().replace(/\\/gu, "/");
  if (!name) return { ok: false, problem: "Enter a file name." };
  if (name.startsWith("/") || name.startsWith("~") || /^[A-Za-z]:/u.test(name)) {
    return { ok: false, problem: "Use a file name inside the project, not an absolute path." };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/u.test(name)) return { ok: false, problem: "The file name has control characters." };
  const segments = name.split("/");
  if (segments.some((segment) => segment === ".." || segment === "")) {
    return { ok: false, problem: "The file name cannot contain empty or '..' folders." };
  }
  if (!name.toLowerCase().endsWith(`.${format}`)) name = `${name}.${format}`;
  if (name.length > 200) return { ok: false, problem: "The file name is too long." };
  return { ok: true, fileName: name };
}

/** The first message of the task that creates the document. Pure. */
export function buildDocumentTemplatePrompt(
  template: Pick<DocumentTemplate, "title" | "format" | "instructions">,
  input: { fileName: string; topic?: string },
): string {
  const topic = input.topic?.trim().slice(0, DOCUMENT_TEMPLATE_TOPIC_MAX);
  return [
    `Create the ${DOCUMENT_TEMPLATE_FORMAT_LABELS[template.format]} \`${input.fileName}\` in this project with the CreateDocument tool, from the "${template.title}" template.`,
    "",
    `Template: ${template.instructions}`,
    "",
    topic
      ? `Topic and details:\n${topic}`
      : "No topic was given: ask me what the document is about before creating it.",
    "",
    "Do not overwrite an existing file: if the name is taken, stop and ask me. Do not invent facts, numbers or names that are not in the topic or the project; leave clearly marked placeholders instead. When the file is written, tell me its path.",
  ].join("\n");
}

/** A new custom template id from a title and the existing ids. Pure. */
export function newCustomTemplateId(title: string, existing: readonly { id: string }[]): string {
  const base = `custom-${slug(title).slice(0, 40)}`;
  const taken = new Set(existing.map((item) => item.id));
  if (!taken.has(base)) return base;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}
