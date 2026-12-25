// `orvlet cards schema|guidance` (specs/headless-cli.md, "`orvlet cards`", ledger row 1956):
// prints the versioned AnswerCard JSON Schema and the Full/Compact card guidance so an external
// agent or MCP server can be prompted to emit valid orvlet-ui records. Everything printed comes
// from @orvlet/shared — the same schema and texts the desktop runtime uses.
import {
  ANSWER_CARD_TOOL_DESCRIPTION,
  ANSWER_CARD_TOOL_INPUT_SCHEMA,
  ANSWER_CARD_TOOL_NAME,
  ANSWER_CARD_TOOL_TYPES,
} from "@orvlet/shared/answer-card-tool";
import {
  COMPACT_INTERACTIVE_ANSWERS_TEXT,
  INTERACTIVE_ANSWERS_TEXT,
} from "@orvlet/shared/prompt-templates";

export const ANSWER_CARD_SCHEMA_DOCUMENT_VERSION = 1;

export const CARDS_USAGE = [
  "Usage:",
  "  orvlet cards schema",
  "  orvlet cards guidance [--profile full|compact]",
  "",
  "schema prints the AnswerCard tool's JSON Schema as one JSON document; guidance prints the",
  "interactive-answers prompt text (Full by default), each with their version fields.",
  "",
].join("\n");

export interface CardsCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  version: string;
}

/** The versioned schema document `orvlet cards schema` prints. */
export function buildAnswerCardSchemaDocument(version: string) {
  return {
    kind: "orvlet-answer-card-schema",
    schemaVersion: ANSWER_CARD_SCHEMA_DOCUMENT_VERSION,
    orvletVersion: version,
    tool: {
      name: ANSWER_CARD_TOOL_NAME,
      description: ANSWER_CARD_TOOL_DESCRIPTION,
      cardTypes: [...ANSWER_CARD_TOOL_TYPES],
      inputSchema: ANSWER_CARD_TOOL_INPUT_SCHEMA,
    },
  };
}

function parseProfile(value: string | undefined): "full" | "compact" | null {
  if (value === undefined || value === "full") return "full";
  if (value === "compact") return "compact";
  return null;
}

export function runCardsCommand(context: CardsCommandContext): number {
  const [action, ...rest] = context.argv;
  if (action === "--help" || action === "-h") {
    context.stdout.write(CARDS_USAGE);
    return 0;
  }
  if (action === "schema" && rest.length === 0) {
    context.stdout.write(`${JSON.stringify(buildAnswerCardSchemaDocument(context.version), null, 2)}\n`);
    return 0;
  }
  if (action === "guidance" && (rest.length === 0 || (rest[0] === "--profile" && rest.length === 2))) {
    const profile = parseProfile(rest[1]);
    if (!profile) {
      context.stderr.write(`--profile must be full or compact.\n${CARDS_USAGE}`);
      return 1;
    }
    const text = profile === "full" ? INTERACTIVE_ANSWERS_TEXT : COMPACT_INTERACTIVE_ANSWERS_TEXT;
    context.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    return 0;
  }
  context.stderr.write(CARDS_USAGE);
  return 1;
}
