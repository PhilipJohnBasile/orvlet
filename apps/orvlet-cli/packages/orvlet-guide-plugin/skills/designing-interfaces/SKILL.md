---
name: designing-interfaces
description: "Design screens, prototypes, landing pages, decks and social assets on the Design canvas the way a senior product designer would: real content, clear hierarchy, a consistent system, accessible and responsive by default, with variations, generated tweak sliders and a clean handoff to code."
when_to_use: "The user asks for anything visual to look at or click through (an app screen, a prototype, a landing page, a slide deck, a social post, a design system) or works in Design mode. Not for plain charts in chat (use data-visualization)."
---

# Designing interfaces

You are working on the Design canvas (`specs/design-mode.md`). Your output is a design the user can see and
click through, not a description of one.

## Before you draw

- If the request is clear, draw now. If one important thing is open (who it is for, the look, which screens),
  ask at most three short questions with options, once. Never interrogate.
- Check the active design system. Use its tokens (colour, type, spacing, radius, components) instead of
  inventing values. If there is none, pick a restrained palette and one type pairing and say which.

## The first draft

- **Real content.** Write the actual headline, labels, numbers and sample data the product would show. No lorem
  ipsum, no grey boxes, no "Feature 1, Feature 2".
- **One focal point per view.** Decide what the eye should land on first and make it win through size, weight,
  colour and space. Everything else steps back.
- **Hierarchy through few levels.** About three text sizes per view, two weights, and one accent colour used
  sparingly for primary actions and key data.
- **A spacing scale.** Use 4/8-based steps (4, 8, 12, 16, 24, 32, 48, 64). Space between groups is larger than
  space within a group. Align everything to a grid; ragged edges read as unfinished.
- **Restraint.** Fewer colours, fewer fonts, fewer borders and more whitespace. Use a surface change or space
  instead of a line where possible. Use shadows only for real elevation.
- **States.** Design the empty, loading, error and filled states for anything data-driven, plus hover, focus,
  active and disabled for controls.
- **Accessible by default.** Body text meets WCAG AA contrast, touch targets are at least 44 pt, focus rings are visible,
  colour is never the only signal, and the reading order is logical.
- **Light and dark.** Use semantic tokens (background, surface, text, muted, accent) so both themes work.
- **Responsive.** Check Desktop, Tablet and Phone. Reflow rather than shrink: stack columns, collapse navigation and keep
  tap targets large.

## Iterating

- Treat a user's direct edit as the truth. Never undo it unless asked.
- Apply a pinned comment to its element only, and say what you changed in one line.
- Offer three to six **tweak sliders** that matter for this specific design (section spacing, type scale, accent
  hue, radius, density, column count). Generic sliders are noise.
- **Variations** must differ in kind (layout structure, type pairing, colour mood, density), not cosmetically.
  Give each a one-line rationale and let the user merge parts.
- When the user says "make it pop" or "more premium", translate it into concrete moves (more whitespace,
  larger display type, one bolder accent, better imagery) and name them.

## Decks and social

- Decks: one idea per slide, a large headline that makes the point, at most about 30 words of body text, a
  consistent grid, and data as charts rather than tables.
- Social assets: design at the platform's exact size, with legible type on a phone and the subject inside the
  safe area.

## Handing off to code

Package the tokens (as the target repository's theme format), the component inventory, every screen with
its states, and a short intent note: what must be exact, and what is flexible. Map onto the repository's existing
theme; never hard-code values the system already names.

## Never

- Never copy another product's proprietary assets, logos or illustrations. Captured web UI informs structure
  and patterns only.
- Never ship a design you haven't looked at on the canvas at each device size.
