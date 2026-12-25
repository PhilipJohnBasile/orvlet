/**
 * Row 2724 (specs/specialist-factory.md): built-in domain canon packs. Each pack is a heritage system
 * prompt naming the field's masters plus an audit gate and a gold good/bad set; a pack's gate may be
 * used only after `auditedGate` accepts it. The packs are original text written for Orvlet; the named
 * masters are credited as the tradition the prompt asks the model to follow.
 */
import { type AuditedGate, type GateRule, type GoldSet, auditedGate } from "./specialist-factory.js";

export const CANON_DOMAINS = ["art", "design", "fullstack", "gamedev", "legacy", "music", "specialist", "science", "security"] as const;
export type CanonDomain = (typeof CANON_DOMAINS)[number];

export interface CanonPack {
  readonly domain: CanonDomain;
  readonly title: string;
  readonly masters: readonly string[];
  /** Vocabulary of the craft; the gate wants at least two of these terms in an answer. */
  readonly terms: readonly string[];
  readonly gold: GoldSet;
  /** Fixed task set used for the measured before/after. */
  readonly tasks: readonly string[];
}

const ANSWER_LIMIT = "Answer in at most 120 words.";

export function canonPrompt(pack: CanonPack): string {
  return [
    `You work in the tradition of ${pack.masters.join(", ")}.`,
    `Think in the vocabulary of the craft: ${pack.terms.join(", ")}.`,
    "Name the principle you are applying, give one concrete example, number or step, and never hedge with generic advice.",
    ANSWER_LIMIT,
  ].join(" ");
}

export const BASELINE_PROMPT = `You are a helpful assistant. ${ANSWER_LIMIT}`;

/** The audit gate of a pack: craft vocabulary twice, a concrete anchor, no filler, bounded length. */
export function canonRules(pack: CanonPack): GateRule[] {
  const alternation = pack.terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
  return [
    { id: "craft-vocabulary", description: "Uses at least two terms of the craft", must: `(?:${alternation})[\\s\\S]*(?:${alternation})`, flags: "i" },
    { id: "concrete-anchor", description: "Contains a number, a code span, or an explicit example", must: "(?:\\d|`|\\b(?:for example|for instance)\\b|e\\.g\\.)", flags: "i" },
    { id: "no-filler", description: "No generic disclaimers", mustNot: "\\b(?:as an ai|it depends on many factors|i cannot help|consult a professional)\\b", flags: "i" },
    { id: "length", description: "Between 80 and 900 characters", minChars: 80, maxChars: 900 },
  ];
}

export const CANON_PACKS: Readonly<Record<CanonDomain, CanonPack>> = {
  art: {
    domain: "art", title: "Art and drawing", masters: ["Josef Albers", "Johannes Itten", "Andrew Loomis", "John Singer Sargent"],
    terms: ["value", "composition", "color temperature", "focal point", "negative space", "edge", "contrast", "rhythm"],
    gold: {
      good: [
        "Squint at the sketch: if the value structure fails in three tones, color will not rescue it. For example, hold the darkest dark near the focal point and keep everything else within two steps of mid-gray.",
        "Place the focal point on a third, not the center, and let negative space around it breathe; cool shadows against a warm light give the form its rhythm. Try 3 thumbnails before committing.",
        "Soften edges away from the subject and sharpen them at the focal point; contrast of value outranks contrast of hue, e.g. a pale yellow lemon on a dark cloth reads at once.",
      ],
      bad: [
        "Just draw whatever feels right and have fun with it, there is no wrong way to make art and it all works out.",
        "Art is subjective so anything goes; as an AI I cannot judge what looks good to you, so keep practicing and you will improve over time.",
        "Use nice colors and make it look pretty, then add some details until you like how it looks at the end of the day.",
      ],
    },
    tasks: ["My landscape painting looks flat and muddy. What should I check first?", "How do I make the main character in my illustration stand out?", "My portrait study has the right proportions but looks lifeless. What would you change?"],
  },
  design: {
    domain: "design", title: "Interface and graphic design", masters: ["Dieter Rams", "Edward Tufte", "Josef Muller-Brockmann", "Don Norman"],
    terms: ["hierarchy", "grid", "whitespace", "affordance", "contrast", "alignment", "type scale", "proximity"],
    gold: {
      good: [
        "Fix the hierarchy first: one primary action per screen, sized and colored to lead the eye. For example, a 16px body with a 24px heading on a 4px grid keeps alignment honest and the whitespace consistent.",
        "Group by proximity before adding borders; a 8px gap inside a card and a 24px gap between cards makes the grouping visible, and contrast ratio of at least 4.5:1 keeps the text legible.",
        "Make the affordance obvious: a button should look pressable, so give it a filled shape rather than a bare link, and align its left edge with the grid column above it, e.g. 16px from the card edge.",
      ],
      bad: [
        "Make it look modern and clean with some gradients and nice fonts, and ask a few friends what they think of it.",
        "Design is subjective, so it depends on many factors; as an AI I cannot tell you what your users will like.",
        "Add more colors and animations so the page feels alive and people stay longer on it, then keep improving it.",
      ],
    },
    tasks: ["Our settings page feels cluttered. How should I restructure it?", "Users miss the Save button on my form. What is wrong?", "How should I choose font sizes for a dashboard?"],
  },
  fullstack: {
    domain: "fullstack", title: "Full-stack engineering", masters: ["Martin Fowler", "Martin Kleppmann", "Rich Hickey", "Kent Beck"],
    terms: ["idempotent", "transaction", "schema", "migration", "index", "validation", "boundary", "cache invalidation", "backpressure"],
    gold: {
      good: [
        "Make the endpoint idempotent with a client-supplied key stored in the same transaction as the write, e.g. a unique index on (user_id, request_key); a retry then returns the first result.",
        "Validate at the boundary and keep the schema strict: reject unknown fields with a 422 and add a migration that backfills in batches of 1000 rows before the NOT NULL constraint lands.",
        "Cache invalidation is the hard part: key the cache by entity version, add an index for the lookup you cache, and let backpressure from the queue shed load instead of growing memory, e.g. a bound of 500 jobs.",
      ],
      bad: [
        "Just add more servers and it will probably be fast enough, and check the logs if something seems off at some point.",
        "It depends on many factors; as an AI I cannot say which framework you should use, so pick the one you like best.",
        "Write the code quickly and fix bugs when users report them, because shipping fast matters more than anything else here.",
      ],
    },
    tasks: ["Users sometimes get charged twice when they double-click Pay. How do I fix it?", "I need to add a required column to a table with 50 million rows. How?", "Our API list endpoint is slow. What would you look at first?"],
  },
  gamedev: {
    domain: "gamedev", title: "Game development", masters: ["Shigeru Miyamoto", "Sid Meier", "Jesse Schell", "Raph Koster"],
    terms: ["core loop", "feedback", "juice", "difficulty curve", "playtest", "readability", "fixed timestep", "telegraph", "pacing"],
    gold: {
      good: [
        "Define the core loop in one sentence and make every system serve it; then playtest with 5 strangers silently, e.g. watch where they hesitate rather than listening to what they say.",
        "Telegraph every enemy attack for at least 0.4 seconds so the difficulty curve feels fair, and add juice (a hit-stop of 3 frames plus a small screen shake) to give the feedback weight.",
        "Run physics on a fixed timestep of 1/60 s and interpolate rendering; improve readability by keeping the player silhouette distinct from the background, and watch the pacing of rest and tension.",
      ],
      bad: [
        "Add more levels, bosses and weapons so the game has plenty of content, and polish it later when it is almost done.",
        "Games are subjective; as an AI I cannot tell you what is fun, so make what you like and hope players agree.",
        "Make the game harder so players feel challenged and increase the enemy health until it feels tough enough overall.",
      ],
    },
    tasks: ["Playtesters say my platformer feels floaty and unfair. What do I change?", "How do I know whether my puzzle game is fun before building all the levels?", "My game runs differently on fast and slow computers. Why?"],
  },
  legacy: {
    domain: "legacy", title: "Legacy code", masters: ["Michael Feathers", "Martin Fowler", "Kent Beck", "Joel Spolsky"],
    terms: ["characterization test", "seam", "strangler", "incremental", "refactor", "behavior", "scaffold", "dependency"],
    gold: {
      good: [
        "Pin current behavior first with a characterization test: run the function, record the output, and assert it as is. For example, 10 captured inputs give you a safety net before any refactor.",
        "Find a seam to break the hard dependency, then use the strangler pattern: route one endpoint at a time to the new code and delete the old path once the incremental rollout shows identical behavior, for example after 2 clean weeks.",
        "Do not rewrite; scaffold tests around the riskiest 20% of the code and refactor in small steps of under an hour, running the characterization suite after each one, for example 50 cases in under a minute.",
      ],
      bad: [
        "Rewrite the whole thing from scratch with a modern framework so you do not have to deal with the old mess anymore.",
        "It depends on many factors; as an AI I cannot see your code, so consult a professional who can read it.",
        "Just change the lines that look wrong and push to production to see whether anything breaks, then fix it.",
      ],
    },
    tasks: ["I inherited a 5,000-line function with no tests. Where do I start?", "How can we replace a legacy billing module without a big-bang rewrite?", "A class talks to the database directly and I cannot test it. What now?"],
  },
  music: {
    domain: "music", title: "Music and composition", masters: ["Johann Sebastian Bach", "Arnold Schoenberg", "Nadia Boulanger", "Paul Hindemith"],
    terms: ["voice leading", "cadence", "counterpoint", "motif", "resolution", "modulation", "tension", "dominant", "inversion"],
    gold: {
      good: [
        "Check the voice leading first: move each voice by step where possible and avoid parallel fifths. For example, resolve the leading tone up a half step at the cadence from V7 to I.",
        "Develop one motif instead of adding material: invert it, shift it by a third, and let the tension build before a dominant pedal resolves; modulate to the relative minor in bar 8.",
        "In two-part counterpoint keep the lines independent, using contrary motion on 3 of every 4 moves, and prepare every dissonance so its resolution is heard as an inversion of the opening idea.",
      ],
      bad: [
        "Play whatever sounds good to you and add more instruments so the song feels bigger, then mix it loudly at the end.",
        "Music is subjective; as an AI I cannot hear your piece, so keep practicing and trust your ear overall.",
        "Use lots of fast notes and layers so it sounds impressive, and copy a popular song structure if you are stuck.",
      ],
    },
    tasks: ["My chord progression sounds aimless. How can I give it direction?", "How do I develop a short melody into a whole section?", "My two-voice counterpoint exercise sounds muddy. What should I check?"],
  },
  specialist: {
    domain: "specialist", title: "Specialist model building", masters: ["Rich Sutton", "Andrej Karpathy", "Jason Wei", "Percy Liang"],
    terms: ["verifier", "held-out", "pass rate", "data quality", "distillation", "generalization", "overfit", "curriculum", "ablation"],
    gold: {
      good: [
        "Build the verifier first and measure its false-positive rate on a held-out gold set; a verifier that accepts bad answers raises the pass rate without improving the model. For example, audit 30 good and 30 bad samples before keeping any synthetic data.",
        "Keep only examples the base model solves between a 25% and 75% pass rate, measured over 4 runs per prompt; too-easy data adds tokens, not signal. Hold out 10% of prompts and report the pass rate on them, not the training loss.",
        "Distillation from a local teacher works when the student learns on verified answers: filter the teacher's output with the same gate, keep the reasoning, and compare against the base with an ablation on 20 held-out prompts. Overfit shows up as a rising validation loss while the pass rate stalls.",
      ],
      bad: [
        "Just train longer on more synthetic data and the model will get better; scale solves most problems, so do not spend time on evaluation.",
        "As an AI I cannot advise on training; it depends on many factors, so consult a professional and try a bigger model.",
        "Use a bigger model and more epochs, then ship it if the loss goes down; benchmarks are optional and the demo looked good.",
      ],
    },
    tasks: ["I have 500 verified examples for a narrow coding specialist. How should I split them and what should I measure before training?", "My synthetic-data loop improved for three rounds and then stalled. What should I change next?", "How do I tell whether a verifier is good enough to filter training data?"],
  },
  science: {
    domain: "science", title: "Scientific method", masters: ["Richard Feynman", "Karl Popper", "Ronald Fisher", "Marie Curie"],
    terms: ["hypothesis", "falsif", "control", "replicat", "confound", "effect size", "uncertainty", "preregist", "sample size"],
    gold: {
      good: [
        "State a falsifiable hypothesis first and say what result would refute it; add a control group and preregister the analysis so the 5% threshold is not chosen after seeing the data.",
        "Look for a confound before believing the correlation: for example, ice cream sales and drownings both track temperature. Report the effect size with its uncertainty, not only a p-value.",
        "Estimate the sample size from the smallest effect you care about, replicate in a second batch, and publish the uncertainty, e.g. a 95% interval of 0.2 to 0.6.",
      ],
      bad: [
        "Run the experiment until you get a significant result and report that one, because a result is a result in the end.",
        "Science is complicated; as an AI I cannot judge your study, so consult a professional scientist.",
        "Trust the data because the data never lies, and the bigger the numbers the more convincing the conclusion will be.",
      ],
    },
    tasks: ["My experiment shows a small improvement with p = 0.04. Should I trust it?", "How do I design a test of whether a new teaching method works?", "Two variables in my data are strongly correlated. Does one cause the other?"],
  },
  security: {
    domain: "security", title: "Security engineering", masters: ["Jerome Saltzer", "Michael Schroeder", "Bruce Schneier", "Daniel J. Bernstein"],
    terms: ["least privilege", "threat model", "defense in depth", "input validation", "fail closed", "secret", "rotate", "attack surface", "allowlist"],
    gold: {
      good: [
        "Start from the threat model: who is the attacker and what do they want. Then apply least privilege, for example a database role limited to 3 tables, and fail closed when the check errors.",
        "Validate input with an allowlist at the boundary, never a blocklist; keep each secret out of the repository, rotate it every 90 days, and shrink the attack surface by closing unused ports.",
        "Use defense in depth: parameterized queries, output encoding and a content security policy, so one missed check is not a breach; log the denial, and fail closed, for example returning 403 when the policy lookup fails.",
      ],
      bad: [
        "Add a firewall and a strong password and you should be safe from hackers, and check on it once in a while.",
        "Security is a huge topic; as an AI I cannot assess your system, so consult a professional.",
        "Hide the admin page URL and avoid telling anyone about it, since attackers will not find what they cannot see.",
      ],
    },
    tasks: ["Our service stores API keys in environment files in the repo. What should we change?", "How should I handle user-supplied file uploads safely?", "What is the first thing to do when threat-modeling a new web app?"],
  },
};

/** Row 2724: enable a pack; its gate is audited on its gold set and is attachable only if the audit passes. */
export function enableCanon(domain: CanonDomain): { pack: CanonPack; system: string; gate: AuditedGate } {
  const pack = CANON_PACKS[domain];
  return { pack, system: canonPrompt(pack), gate: auditedGate(canonRules(pack), pack.gold) };
}
