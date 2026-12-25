---
name: write-in-my-style
description: "Analyze the user's authentic writing style, voice, tone, and pacing from local workspace documents or knowledge collections, and draft or refine writing matching that persona."
when_to_use: "Use when the user asks to write in their style, mimic their voice, emulate their prose, or draft personal communications, articles, notes, or messages grounded in their past writings."
---

# Write in My Style

A skill for capturing, analyzing, and emulating a user's distinctive writing persona using local documents and knowledge collections (`specs/knowledge-collections.md`).

## Core Principles

1. **Grounded in Real Samples**: Never guess or emulate generic "human" writing. First locate authentic writing samples produced by the user.
2. **Multi-Dimensional Style Extraction**: Analyze rhythm, sentence architecture, tone, vocabulary, and structural formatting.
3. **Eliminate Synthetic AI Markers**: Avoid formulaic AI transition tropes ("delve into", "testament to", "it's crucial to", "rich tapestry", "furthermore", "in conclusion").
4. **Contextual Fidelity**: Apply the user's style to the target genre (e.g. email, technical documentation, architectural note, or article) without distorting clarity.

## Step 1: Discover Style Sources

1. **Knowledge Collections Search**:
   If knowledge collections are available, query `KnowledgeSearch` for terms like "notes", "thoughts", "drafts", "journal", "emails", or personal writings.
2. **Local Workspace Inspection**:
   Use `Glob` and `Read` to inspect files likely authored by the user:
   - Personal markdown files (`notes/`, `docs/`, `journal/`, `drafts/`, `README.md`).
   - Recent commit messages or technical decision records.
   - Project specifications or commentary.
3. **Filtering Samples**:
   Exclude third-party vendor documentation, copied licenses, generated code comments, or formal legal boilerplate.

## Step 2: Analyze the Voice Profile

Examine the gathered samples across 5 core dimensions:

| Dimension | Questions to Evaluate | Examples / Observations |
| :--- | :--- | :--- |
| **Pacing & Length** | Short, punchy sentences or long, subordinate clauses? | Staccato vs expansive periodic sentences. |
| **Tone & Stance** | Pragmatic, dry, wry, authoritative, conversational, humble? | Direct, no-fluff assertions vs hedged caveats. |
| **Vocabulary & Diction** | Concrete/technical or abstract? Formal or colloquial? | Plain Anglo-Saxon verbs vs Latinate abstractions. |
| **Punctuation & Syntax** | Heavy use of em-dashes, semicolons, parentheses, or fragments? | Frequent parenthetical asides or clean periods. |
| **Formatting Habits** | Bullet points, bold keywords, dense paragraphs, or numbered steps? | Minimalist headers, concise paragraphs. |

## Step 3: Drafting & Persona Emulation

1. Compose the requested content adhering strictly to the user's voice profile.
2. Match paragraph density and transition style. If the user rarely uses bullet points, use prose. If the user writes terse, bulleted summaries, adopt that structure.
3. Retain the user's characteristic quirks: capitalization preferences, greeting and sign-off formats, and idiosyncratic phrasing.

## Step 4: Quality & Anti-Cliché Verification

Before concluding, verify:
- [ ] Does the text sound natural when read aloud in the user's voice?
- [ ] Are all generic LLM stock phrases completely purged?
- [ ] Is the terminology and domain register accurate for the context?
- [ ] If deliverables are produced, use `present` to declare outputs and summarize style alignments applied.
