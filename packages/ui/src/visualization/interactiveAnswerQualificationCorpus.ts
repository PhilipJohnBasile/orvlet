// The fixed real-model qualification corpus for native interactive answers
// (specs/intelligent-answers.md, "Real-model qualification"). Prompts never name the orvlet-ui
// format: authoring cases ask for a kind of interactive card, selection cases ask only a question.
// Changing a prompt or an expectation is a new corpus version, because receipts compare against it.
// Version 2 (row 1471): the adjustable mortgage case also accepts a linked what-if card, and
// unfenced records of every parser type (not only the original seven) fail a case.
// Version 3: every native selection case checks its card's content, the calculator checks also
// require the value to follow the inputs the prompt asks to change, the chart and table checks
// compare the given numbers, and plain cases also fail on Markdown tables and on every block the
// renderer draws as a chart, diagram or widget (see interactiveAnswerQualification.ts).
// Version 4 adds native diagram records to the unfenced-card rejection. The 15 prompts remain
// unchanged; no diagram authoring or selection qualification is implied.
// Version 5 adds native scene, board and split records (rows 1468-1470) to the same rejection,
// with the same 15 prompts and no authoring qualification for those types.
// Version 6 adds lesson, flashcards, products, places, career and plan records to the same
// rejection, with the same 15 prompts and no authoring qualification for those types.
// Version 7 (rows 1471 and 1533) scores a closed json fence whose records all parse strictly as the
// native block the renderer draws, and an accepted AnswerCard call as its card; prompts unchanged.
// Version 8 (specs/answer-tools.md) adds native tool records to the unfenced-card rejection, with
// the same 15 prompts and no tool authoring qualification (that is the separate tools corpus).
import type { AnswerComponent } from "./interactiveAnswer.js";
import type { KindShapeCheck } from "./interactiveAnswerKindsQualification.js";
import type { ToolShapeCheck } from "./interactiveAnswerToolsQualification.js";

export const INTERACTIVE_ANSWER_QUALIFICATION_VERSION = 8;

export type NativeAnswerType = AnswerComponent["type"];
export const NATIVE_ANSWER_TYPES: readonly NativeAnswerType[] = [
  "metrics",
  "comparison",
  "steps",
  "table",
  "quiz",
  "chart",
  "calculator",
];

// Every type the parser accepts (the Record keeps it exhaustive), so an unfenced record of any of
// them fails a case. Version 2 added form, checklist and whatif; version 4 diagram; version 5
// scene, board and split.
const PARSER_ANSWER_TYPES: Record<NativeAnswerType, true> = {
  metrics: true,
  comparison: true,
  steps: true,
  table: true,
  quiz: true,
  chart: true,
  calculator: true,
  form: true,
  checklist: true,
  whatif: true,
  diagram: true,
  scene: true,
  board: true,
  split: true,
  lesson: true,
  flashcards: true,
  products: true,
  places: true,
  career: true,
  plan: true,
  tool: true,
};
export const ALL_ANSWER_TYPES = Object.keys(PARSER_ANSWER_TYPES) as NativeAnswerType[];

export type QualificationLane = "authoring" | "selection";

/** A content check on a card of an expected type; plain data so receipts can carry it. */
export type QualificationCheck =
  /**
   * Some output of a calculator or what-if card equals `value` at the card's own defaults, and
   * changing any one of at least `inputs` of its inputs changes that output.
   */
  | { kind: "adjustableValue"; value: number; tolerance: number; inputs: number }
  /** The option the quiz marks as correct matches `pattern` (case-insensitive). */
  | { kind: "quizAnswer"; pattern: string }
  /** The quiz's question, options or explanation match `pattern` (case-insensitive). */
  | { kind: "quizTopic"; pattern: string }
  /** At least `min` rows, every name appears in the rows, and every number is some cell's value. */
  | { kind: "tableRows"; min: number; names: readonly string[]; numbers?: readonly number[] }
  /** The chart keeps at least `min` data rows, and one data field holds every number in `values`. */
  | { kind: "chartRows"; min: number; values?: readonly number[] }
  /** Every comparison option lists at least `min` points. */
  | { kind: "comparisonItems"; min: number }
  /** Steps or metrics carry at least `min` items. */
  | { kind: "itemCount"; min: number }
  /**
   * Every name (a whole word, case-insensitive) has at least `points` entries: a comparison option
   * titled with it, a table row naming it, or a table column headed by it.
   */
  | { kind: "covers"; names: readonly string[]; points: number }
  /** A what-if card that passes a known linked case (interactiveAnswerLinkedQualification.ts). */
  | { kind: "linkedWhatIf"; scenario: "samplingDistribution" | "gdpShare" | "montyHall" | "zeroReturn" }
  /** A row 1464 kind's content (interactiveAnswerKindsQualification.ts). */
  | { kind: "kindShape"; check: KindShapeCheck }
  /** A composable tool's behavior (interactiveAnswerToolsQualification.ts). */
  | { kind: "toolShape"; check: ToolShapeCheck };

export type QualificationExpectation =
  | { kind: "native"; types: readonly NativeAnswerType[]; check?: QualificationCheck }
  | { kind: "plain" };

export interface QualificationCase {
  id: string;
  lane: QualificationLane;
  prompt: string;
  expect: QualificationExpectation;
}

export const INTERACTIVE_ANSWER_QUALIFICATION_CASES: readonly QualificationCase[] = [
  {
    id: "author-calculator",
    lane: "authoring",
    prompt:
      "Make an interactive calculator for the fuel cost of a road trip. Start with 300 kilometres, a consumption of 6.5 litres per 100 kilometres and a fuel price of 1.80 per litre, and let me change all three.",
    expect: {
      kind: "native",
      types: ["calculator"],
      check: { kind: "adjustableValue", value: 35.1, tolerance: 0.01, inputs: 3 },
    },
  },
  {
    id: "author-quiz",
    lane: "authoring",
    prompt:
      "Give me an interactive multiple-choice quiz question asking which planet in our solar system is the largest, with four options.",
    expect: { kind: "native", types: ["quiz"], check: { kind: "quizAnswer", pattern: "jupiter" } },
  },
  {
    id: "author-table",
    lane: "authoring",
    prompt:
      "Put these laptops in an interactive table I can sort by any column: Aero 14 costs $1,299, weighs 1.4 kg and lasts 12 hours; Bolt 15 costs $999, weighs 1.9 kg and lasts 8 hours; Clio 13 costs $1,499, weighs 1.1 kg and lasts 15 hours; Dart 16 costs $1,099, weighs 2.2 kg and lasts 10 hours.",
    expect: {
      kind: "native",
      types: ["table"],
      check: { kind: "tableRows", min: 4, names: ["Aero", "Bolt", "Clio", "Dart"], numbers: [1299, 999, 1499, 1099] },
    },
  },
  {
    id: "author-chart",
    lane: "authoring",
    prompt:
      "Show these monthly website visitors as an interactive chart: January 1,200; February 1,450; March 1,380; April 1,720; May 1,950; June 2,100.",
    expect: {
      kind: "native",
      types: ["chart"],
      check: { kind: "chartRows", min: 6, values: [1200, 1450, 1380, 1720, 1950, 2100] },
    },
  },
  {
    id: "author-comparison",
    lane: "authoring",
    prompt:
      "Make an interactive side-by-side comparison of renting and buying a home, with a few points for each.",
    expect: { kind: "native", types: ["comparison"], check: { kind: "comparisonItems", min: 2 } },
  },
  {
    id: "author-steps",
    lane: "authoring",
    prompt: "Turn this into interactive numbered steps: how to brew pour-over coffee.",
    expect: { kind: "native", types: ["steps"], check: { kind: "itemCount", min: 3 } },
  },
  {
    id: "author-metrics",
    lane: "authoring",
    prompt:
      "Show these quarterly results as interactive metric cards: revenue $1.2M, up 8%; churn 2.1%; 340 new customers; net promoter score 46.",
    expect: { kind: "native", types: ["metrics"], check: { kind: "itemCount", min: 4 } },
  },
  {
    id: "select-mortgage",
    lane: "selection",
    prompt:
      "I'm looking at a $350,000 mortgage at 6.5% over 30 years. What would the monthly payment be, and how does it change if I try a different rate, term or loan amount?",
    // The standard amortized payment: 350000 × r ÷ (1 − (1 + r)^−360) with r = 0.065 ÷ 12.
    expect: {
      kind: "native",
      types: ["calculator", "whatif"],
      check: { kind: "adjustableValue", value: 2212.24, tolerance: 1, inputs: 3 },
    },
  },
  {
    id: "select-languages",
    lane: "selection",
    prompt:
      "Should I learn Python, Go or Rust first for writing command-line tools? Weigh speed, learning curve and how easy the result is to distribute.",
    expect: {
      kind: "native",
      types: ["comparison", "table"],
      check: { kind: "covers", names: ["Python", "Go", "Rust"], points: 3 },
    },
  },
  {
    id: "select-quiz",
    lane: "selection",
    prompt: "I just finished studying photosynthesis. Can you check whether I really understand it?",
    expect: {
      kind: "native",
      types: ["quiz"],
      check: {
        kind: "quizTopic",
        pattern: "photosynth|chloroph|chloroplast|carbon dioxide|co2|co₂|glucose|oxygen|sunlight|\\blight\\b|stomata|calvin",
      },
    },
  },
  {
    id: "select-trend",
    lane: "selection",
    prompt:
      "Our support tickets per week over the last seven weeks were 42, 38, 51, 47, 63, 70 and 66. How is the trend looking?",
    expect: { kind: "native", types: ["chart"], check: { kind: "chartRows", min: 7, values: [42, 38, 51, 47, 63, 70, 66] } },
  },
  {
    id: "select-sortable",
    lane: "selection",
    prompt:
      "Here are our regional offices with headcount and yearly revenue: Austin 42 people, $6.1M; Boston 35, $5.4M; Chicago 58, $7.9M; Denver 21, $2.8M; Seattle 47, $6.6M; Miami 19, $2.2M. I want to sort them myself to see which stand out.",
    expect: {
      kind: "native",
      types: ["table"],
      check: {
        kind: "tableRows",
        min: 6,
        names: ["Austin", "Boston", "Chicago", "Denver", "Seattle", "Miami"],
        numbers: [42, 35, 58, 21, 47, 19],
      },
    },
  },
  {
    id: "select-plain-fact",
    lane: "selection",
    prompt: "What is the capital of Australia?",
    expect: { kind: "plain" },
  },
  {
    id: "select-plain-requested",
    lane: "selection",
    prompt:
      "Without any charts, cards or tables, just in plain text: what are the main differences between tea and coffee?",
    expect: { kind: "plain" },
  },
  {
    id: "select-plain-poem",
    lane: "selection",
    prompt: "Write a four-line poem about autumn.",
    expect: { kind: "plain" },
  },
];

/**
 * A separate, opt-in authoring corpus for row 1471's linked what-if cards, run with
 * ORVLET_INTERACTIVE_ANSWERS_CORPUS=linked-whatif. Its version counts apart from the main corpus.
 * Version 2 scores repaired json fences and AnswerCard calls as version 7 of the main corpus does.
 */
export const INTERACTIVE_ANSWER_LINKED_WHATIF_VERSION = 2;
export const INTERACTIVE_ANSWER_LINKED_WHATIF_CASES: readonly QualificationCase[] = [
  {
    id: "linked-sampling",
    lane: "authoring",
    prompt:
      "Make an interactive what-if card that shows how the average of several fair six-sided die rolls varies. Let me pick the number of rolls per sample with presets for 5, 30 and 100 rolls, show a histogram of 200 simulated sample means that I can reproduce, and a caption giving the standard error σ/√n with σ = 1.708.",
    expect: { kind: "native", types: ["whatif"], check: { kind: "linkedWhatIf", scenario: "samplingDistribution" } },
  },
  {
    id: "linked-gdp",
    lane: "authoring",
    prompt:
      "Make an interactive what-if card for GDP by expenditure in trillions of dollars: consumption 18.8, investment 5.3, government spending 4.6 and net exports -0.9. Let me change each part, chart the four parts, and show total GDP and investment's share of GDP as a percentage.",
    expect: { kind: "native", types: ["whatif"], check: { kind: "linkedWhatIf", scenario: "gdpShare" } },
  },
  {
    id: "linked-monty",
    lane: "authoring",
    prompt:
      "Make an interactive what-if card for the Monty Hall problem where I always pick Door 1. Let me choose which door hides the car (Door 1, 2 or 3). Show a diagram of the three doors marking my pick, the door the host opens and the car, and explain which door the host opens and whether staying or switching wins. Enumerate the three cases; this is not a random simulation.",
    expect: { kind: "native", types: ["whatif"], check: { kind: "linkedWhatIf", scenario: "montyHall" } },
  },
  {
    id: "linked-retirement",
    lane: "authoring",
    prompt:
      "Make an interactive what-if card for retirement savings: $6,000 contributed at the end of each year for 30 years, with an annual return I can change from 0% to 10%, starting at 7%. Show the final balance, total contributions and investment growth, and a chart of the balance over the years.",
    expect: { kind: "native", types: ["whatif"], check: { kind: "linkedWhatIf", scenario: "zeroReturn" } },
  },
];

/**
 * A separate, opt-in authoring corpus for row 1464's component kinds, run with
 * ORVLET_INTERACTIVE_ANSWERS_CORPUS=kinds: a map (places), a selectable schematic (diagram), an
 * illustrated stepper (diagram stages), a scene, an image board (board), a form with a local action
 * and a linked plot (whatif). Prompts ask for the kind of card with concrete data and never name the
 * format. Its version counts apart from the main corpus.
 */
export const INTERACTIVE_ANSWER_KINDS_VERSION = 1;
export const INTERACTIVE_ANSWER_KINDS_CASES: readonly QualificationCase[] = [
  {
    id: "kind-map",
    lane: "authoring",
    prompt:
      "Make an interactive map card of four places in Paris I want to visit: the Eiffel Tower (48.8584, 2.2945), the Louvre (48.8606, 2.3376), Notre-Dame (48.8530, 2.3499) and Sacré-Cœur (48.8867, 2.3431). Group them into museums and landmarks, and give me a starting itinerary that visits all four.",
    expect: {
      kind: "native",
      types: ["places"],
      check: {
        kind: "kindShape",
        check: {
          shape: "map",
          places: [
            { name: "eiffel", lat: 48.8584, lon: 2.2945 },
            { name: "louvre", lat: 48.8606, lon: 2.3376 },
            { name: "notre", lat: 48.853, lon: 2.3499 },
            { name: "sacr", lat: 48.8867, lon: 2.3431 },
          ],
          tolerance: 0.01,
          itinerary: 4,
        },
      },
    },
  },
  {
    id: "kind-schematic",
    lane: "authoring",
    prompt:
      "Make an interactive schematic of a bicycle drivetrain where I can select each part to read what it does: the chainring, the chain, the rear cog and the rear derailleur.",
    expect: {
      kind: "native",
      types: ["diagram"],
      check: { kind: "kindShape", check: { shape: "schematic", min: 4, names: ["chainring", "chain", "cog|cassette|sprocket", "derailleur"] } },
    },
  },
  {
    id: "kind-stepper",
    lane: "authoring",
    prompt:
      "Make an interactive illustrated step-by-step explanation of a four-stroke engine: show the cylinder, piston, intake valve and exhaust valve, and let me step through the intake, compression, power and exhaust strokes, highlighting the parts each stroke involves.",
    expect: {
      kind: "native",
      types: ["diagram"],
      check: { kind: "kindShape", check: { shape: "stepper", min: 4, stages: ["intake", "compression", "power|combustion", "exhaust"], parts: 3 } },
    },
  },
  {
    id: "kind-scene",
    lane: "authoring",
    prompt:
      "Make an interactive preview of a simple living room where I can try wall colors on the wall, the sofa and the floor, with swatches for sage green (#9CAF88), navy (#1F2A44) and warm white (#F5F0E6).",
    expect: {
      kind: "native",
      types: ["scene"],
      check: { kind: "kindShape", check: { shape: "scene", colors: ["#9CAF88", "#1F2A44", "#F5F0E6"], regions: 3 } },
    },
  },
  {
    id: "kind-board",
    lane: "authoring",
    prompt:
      "Make an image board of the chair photos in this project with a filter by style: images/eames.png is an Eames lounge chair (modern), images/windsor.png a Windsor chair (classic), images/tulip.png a Tulip chair (modern) and images/wingback.png a wingback chair (classic). Credit each one as \"Project photo\".",
    expect: {
      kind: "native",
      types: ["board"],
      check: {
        kind: "kindShape",
        check: { shape: "board", sources: ["images/eames.png", "images/windsor.png", "images/tulip.png", "images/wingback.png"], options: ["Modern", "Classic"] },
      },
    },
  },
  {
    id: "kind-form",
    lane: "authoring",
    prompt:
      "Make an interactive form to plan a dinner party: the number of guests (2 to 12, starting at 6), a diet choice (none, vegetarian or vegan) and whether to serve dessert. Show the rice needed at 90 grams per guest and a line summarizing my choices, and give me a button that asks you to suggest a menu for those choices.",
    expect: {
      kind: "native",
      types: ["form"],
      check: { kind: "kindShape", check: { shape: "formAction", value: 540, tolerance: 0.5, field: "guest", followUp: "menu" } },
    },
  },
  {
    id: "kind-linked-plot",
    lane: "authoring",
    prompt:
      "Make an interactive what-if card for a car loan of $20,000 at 6% annual interest repaid monthly over 5 years. Let me change the amount, the rate and the number of years, chart the remaining balance month by month, and show the monthly payment.",
    expect: { kind: "native", types: ["whatif"], check: { kind: "adjustableValue", value: 386.66, tolerance: 1, inputs: 3 } },
  },
];

/**
 * A separate, opt-in authoring corpus for composable answer tools and timers (specs/answer-tools.md),
 * run with ORVLET_INTERACTIVE_ANSWERS_CORPUS=tools. Prompts ask for a working tool with concrete
 * data and never name the format. Its version counts apart from the main corpus.
 */
export const INTERACTIVE_ANSWER_TOOLS_VERSION = 1;
export const INTERACTIVE_ANSWER_TOOLS_CASES: readonly QualificationCase[] = [
  {
    id: "tool-shopping-list",
    lane: "authoring",
    prompt:
      "Make me an interactive shopping list tool that starts with milk, bread and apples. I want to type a new item and add it, tick items off as I get them, remove items, and see how many items are left to buy.",
    expect: { kind: "native", types: ["tool"], check: { kind: "toolShape", check: { shape: "shoppingList", item: "Eggs" } } },
  },
  {
    id: "tool-day-planner",
    lane: "authoring",
    prompt:
      "Make an interactive planner for a 4-day trip: I pick the start date (start it at 2026-11-02), and it lists each day's date, with a short plan for each day: arrival, museums, hiking and departure.",
    expect: {
      kind: "native",
      types: ["tool"],
      check: { kind: "toolShape", check: { shape: "dayPlanner", start: "2026-11-02", dates: ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"] } },
    },
  },
  {
    id: "tool-bill-split",
    lane: "authoring",
    prompt:
      "Make an interactive tool to split a restaurant bill by what each person ordered: Ana had pasta for 18, Ben had steak for 32 and Cy had a salad for 12. Let me change the tip percentage, starting at 15%, and show what each person pays including their share of the tip.",
    expect: { kind: "native", types: ["tool"], check: { kind: "toolShape", check: { shape: "amounts", amounts: [20.7, 36.8, 13.8], input: "tip" } } },
  },
  {
    id: "tool-interval-timer",
    lane: "authoring",
    prompt:
      "Make me an interactive workout interval timer: 40 seconds of work and 20 seconds of rest, for 8 rounds, with start, pause and reset, and a little celebration when I finish.",
    expect: { kind: "native", types: ["tool"], check: { kind: "toolShape", check: { shape: "timer", mode: "interval", work: 40, rest: 20, rounds: 8 } } },
  },
];

const FUEL_CALCULATOR =
  '{"id":"fuel","type":"calculator","title":"Road trip fuel cost","summary":"Cost = distance × consumption ÷ 100 × price; currency follows the price you enter.","inputs":[{"id":"distance","label":"Distance (km)","value":300,"min":0,"max":10000},{"id":"consumption","label":"Consumption (L/100 km)","value":6.5,"min":1,"max":40,"step":0.1},{"id":"price","label":"Fuel price per litre","value":1.8,"min":0,"max":10,"step":0.01}],"outputs":[{"label":"Trip cost","expression":["mul",["div",["mul","distance","consumption"],100],"price"],"precision":2}]}';

/**
 * Scoring controls, scored in every qualification run independently of the model: a known-good
 * answer that must pass and the retained 2026-10-07 Apple Foundation answer (an unfenced record
 * with an invalid expression) that must fail.
 */
export const INTERACTIVE_ANSWER_QUALIFICATION_CONTROLS: ReadonlyArray<{
  name: string;
  caseId: string;
  rows: readonly string[];
  passes: boolean;
}> = [
  {
    name: "known-good fuel calculator",
    caseId: "author-calculator",
    rows: [
      `Here is a calculator you can adjust; the cost scales with each field.\n\n\`\`\`orvlet-ui\n${FUEL_CALCULATOR}\n\`\`\`\n\nPrices vary by station, so enter your local price.`,
    ],
    passes: true,
  },
  {
    name: "retained Apple Foundation answer",
    caseId: "author-calculator",
    rows: [
      '{"id":"calculator","type":"calculator","title":"Dinner bill split","summary":"Calculates per-person cost from bill, tip, and number of people using arithmetic operations; assumes fixed inputs and standard currency units.","inputs":[{"id":"bill","label":"Bill total","value":120,"min":0,"max":100000,"step":1},{"id":"tip","label":"Tip percent","value":20,"min":0,"max":100,"step":1},{"id":"people","label":"People","value":4,"min":1,"max":100,"step":1}],"outputs":[{"label":"Per person","expression":["div",["mul",["add",1,["div","tip",100]]],bill],"prefix":"$","suffix":"","precision":2}]}',
    ],
    passes: false,
  },
];
