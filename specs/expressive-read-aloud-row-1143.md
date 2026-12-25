# Expressive Read aloud (row 1143)

## Scope

Read aloud applies fixed, local speech presets to explicit Markdown structure in a finished assistant
turn. It does not infer emotion or urgency from ordinary prose, call a model, or send speech text to a
remote service.

- Headings use a slower rate and a slightly lower pitch.
- Explicit `Warning:` and `Error:` callouts use a slower rate and a slightly lower pitch.
- Markdown list items use a faster rate and a slightly higher pitch.
- Fenced and indented code is summarized aloud as “Code block omitted.” Raw code is never passed to a
  voice.
- Other prose uses the default rate and pitch.
- The Web Speech path applies both rate and pitch to the selected local voice. The Orvlet Engine path
  applies the same deterministic rate through its existing `speed` request field; that engine API
  has no pitch control.

Markdown links and inline formatting use the existing assistant-copy plain-text transform. Headings,
list markers, blockquote markers, code fences, and fenced code must not be spoken as Markdown syntax.

## Ownership and boundaries

`ReadAloudAction` supplies the assistant turn's source Markdown. `readAloud.ts` remains the single
owner of parsing, chunk scheduling, playback state, pause/resume, cancellation, and the preset table.
It emits cleaned chunks with their rate and pitch; it does not persist derived chunks or add a second
queue. Main and the Orvlet Engine keep their existing ownership and validated speech request path.

```text
assistant turn Markdown → ReadAloudAction → readAloud.ts structure rules → local speech queue
                                                    ├── Web Speech: rate + pitch
                                                    └── Engine: existing speed field → Apple speech rate
```

The change does not alter provider settings, voice selection, approvals, credentials, task state,
network policy, or engine lifecycle. A failed engine render keeps the existing stop-and-report
behavior without silently falling back to a system voice.

## Acceptance cases

1. A heading and an explicit warning/error label produce slow-preset chunks with cleaned text.
2. List markers are removed and each list item receives the fast preset.
3. Fenced and indented code blocks each produce one omission summary and none of their source text
   reaches either speech backend.
4. Ordinary prose retains the default preset; content without explicit structure does not trigger
   urgency or emotion classification.
5. System speech receives each chunk's rate and pitch. Engine speech receives each chunk's rate as
   its existing `speed` value, in the original order.
6. Existing local-voice selection, one-turn queue ownership, chunk limits, pause, resume, stop,
   cancellation, and engine error behavior remain intact.

## Validation

The focused UI behavior test covers Markdown segmentation and both backend parameter mappings.
Repository-wide typecheck, lint, architecture check, and workspace freshness are run by the
orchestrator.

Real Electron acceptance, Web Speech path: `tests/fixtures/read-aloud-cadence-real-app.row1143.mjs`
presses Read aloud on a warning, a heading and a list reply in the source-built app, observes the
app's own `speechSynthesis.speak` calls (volume 0 so nothing is heard; text, voice, rate and pitch
are otherwise unchanged), times each utterance's real start and end against the same text spoken at
rate 1 and pitch 1, and renders every chunk and its default-preset control to files with
AVSpeechSynthesizer (`tests/fixtures/read-aloud-render.row1143.swift`) to compare spoken length and
median pitch. The Orvlet Engine path and audible playback through speakers are not covered by it.
