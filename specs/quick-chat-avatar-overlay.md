# Quick chat overlay and companion avatar

> **Status: built, except replying inside the overlay.** The full behavior, settings, IPC and tests
> are in [companion-pet-overlay.md](companion-pet-overlay.md); this page summarizes what exists and
> what does not. (An earlier simulation of this feature, which returned invented results, was removed
> on 2026-09-29; none of its files exist.)

## What is built

- **An avatar that follows the agent's state.** An optional pet (Orb, Cat, Robot or a custom image)
  in a small always-on-top overlay window shows, across every Orvlet window, whether a task needs the
  user (an approval or a question), tasks are running, one failed recently, or all is quiet
  (moods `waiting`, `working`, `error`, `idle`), with a line such as "Needs you: Fix login". Clicking
  it opens that task, or shows Orvlet. It never answers approvals. Off by default (Settings → General
  → Companion pet, macOS desktop).
- **A reply bubble.** Above the avatar, the start of the newest assistant reply of any task active in
  the last 30 minutes, with its task title. Clicking the bubble opens that task in its window.

## Not built

- **Typing a reply inside the overlay.** The overlay has no text field; replies are written in the
  task, or with Quick Entry. See [companion-pet-overlay.md](companion-pet-overlay.md), "Quick chat
  bubble".

## Code

- `packages/shared/src/companion-pet.ts`: pets, moods, report building and combining, labels.
- `packages/desktop/src/main/companionPetOverlay.ts`: the overlay window controller in Main.
- `packages/ui/src/companion/CompanionPetReporter.tsx`: each main window's report.
- `packages/ui/src/companion/CompanionPetOverlay.tsx` and
  `packages/desktop/src/renderer/companion-pet.html`: the overlay page (avatar and bubble).
- `packages/ui/src/settings/CompanionPetSettingsRows.tsx`: the settings rows.

## Verification

- `tests/companion-pet.test.ts` (report building and combining, the overlay controller with a fake
  window, the markup for each pet and mood, and the reply bubble).
- Owner check: turn the pet on in a real app, start a task, and watch it switch to working and
  waiting and show the reply bubble.
