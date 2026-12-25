# Opt-in careful-engineer method skill (row 1700)

Status: specified and implemented (2026-10-21; adapted from an earlier project by the same author).

## Goal

Ship an opt-in bundled skill, `careful-engineer` (qualified `orvlet-guide:careful-engineer` in the
bundled `orvlet-guide` plugin), that teaches a verify-before-claiming software engineering method
alongside the MIT license notice and attribution of its source (an earlier project by the same author, Copyright
(c) 2026 Philip John Basile).

## Packaging and opt-in boundary

- Files in `apps/orvlet-cli/packages/orvlet-guide-plugin/skills/careful-engineer/`:
  - `SKILL.md`: skill frontmatter (`name: careful-engineer`) and the four-part method:
    1. **Triage and scope discipline**: identify deliverable, blast radius / reversibility gradient,
       and checkable facts vs genuine user decisions.
    2. **Ground truth over memory**: read files and run checks before asserting state; never
       interpolate missing facts as verified truth.
    3. **Verification loop and tiers**: `understand -> act -> verify -> report`, ranking executed
       behavioral checks above read-back and static reasoning, with calibrated confidence.
    4. **End-of-turn gate (F10)**: never end a turn on an unexecuted plan when work can proceed,
       never claim completion without a check after the last edit, never retry identical failing
       calls three times without diagnosis, and state unrun boundaries plainly.
  - `LICENSE-MIT.txt`: the full MIT license and the `NOTICE.md` attribution.
- **Opt-in only**: unlike `orvlet-guide:orvlet-guide` (which adds a system-prompt rule for questions
  about Orvlet itself), `careful-engineer` adds no automatic system-prompt rule and is loaded only
  when the user or workflow explicitly invokes it.
- Listed in `OFFICIAL_ORVLET_GUIDE_REQUIRED_SEED_PATHS`, `officialSeaPlugins`, and
  `THIRD-PARTY-NOTICES.md`.

## Verification

- `tests/careful-engineer-skill-row1700.test.ts`: verifies that the skill is discovered by the skill
  adapter, remains opt-in (no automatic system-prompt injection), includes its `LICENSE-MIT.txt`
  beside `SKILL.md`, is registered in both bootstrap and SEA seed lists, and is recorded in
  `THIRD-PARTY-NOTICES.md`.
