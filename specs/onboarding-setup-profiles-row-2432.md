# First-install setup profiles (row 2432)

Extends `specs/onboarding.md` and `specs/train-and-export.md`. Orvlet ships as one Electron app; the
only optional heavy components are the Python training add-on's pinned packages. The first install
therefore offers a **chat-only** profile and a **chat and training** profile, with each profile's
extra disk use shown before the user chooses.

## Behaviour

- **Where the choice lives.** Settings → Model library → Train's **Install profile** card is the only
  place to choose a profile. The two profiles are:
  - **Chat only** — no extra components (0 MB). This is the reading when no choice is stored.
  - **Chat and training** — the optional Python training set (`mlx-lm` and its pinned packages), about
    324 MB installed. The size is computed from the same `TRAINING_ADDON_PACKAGES` constants the
    Python add-on card uses, rounded up to whole MiB, so the shown number cannot drift from what is
    installed.
- **Welcome dialog.** Until the calm retune (2026-12-13) the first-run welcome card also showed
  **Choose a setup profile**. It no longer does: the card only says, in a footnote, that training
  tools can be added later in Models (omitted in hosts without local training). Showing or leaving
  the welcome card writes no `orvletSetupProfile` value, so a fresh install keeps the absent value,
  which reads as Chat only, and nothing is installed or defaulted on the user's behalf.
- **Persistence.** Choosing a profile writes `orvletSetupProfile` (`chat` or `chat-training`) through
  the ordinary settings service. An absent or invalid stored value reads as `chat` and does not
  reset other settings. The choice records intent only: selecting Chat and training never starts a
  download, `pip`, or a process.
- **Adding training later.** Settings → Model library → Train starts with an **Install profile** card
  that shows the stored profile, both profiles and their sizes, and lets the user switch. Switching
  records the choice; the existing Python add-on card below installs the pinned environment only
  after an explicit confirmation listing every package and its size. Switching back to Chat only
  keeps an environment the user already created; deleting it stays a separate action.
- **No gate.** The profile does not remove features or block the Train tab: a chat-only user can still
  add training from Settings, and a chat-and-training user can still chat before installing anything.
  Chat, the engine, models, images and voice work unchanged in both profiles.

## Ownership and privacy

The profile is an AppSettings value owned by the Local Host's settings service; the Train card reads
it through the settings hook. No network request, account or telemetry is
involved, and nothing is installed from the profile itself. The welcome card neither reads nor
writes it.

## Verification

- `packages/ui/test/onboardingSetupProfile.row2432.test.ts`: the two profiles, their sizes, the
  stored-value default and invalid-value handling, and the profile line.
- `packages/ui/test/onboardingSetupProfile.row2432.test.tsx`: the Train Install profile card shows both
  profiles with sizes and reports a switch; the welcome card shows no profile choice and writes nothing.
- `packages/shared` settings tests: `orvletSetupProfile` accepts the two values, rejects others, and
  an absent value reads as no stored profile.
- Real app run (`docs/parity-workstreams/receipts/w77-20261030/2432/`,
  `tests/fixtures/row2432-setup-profile.mjs`): the receipt predates the calm retune and showed the
  choices on the welcome card. The fixture now checks that the welcome card shows no profile choice
  and writes no `orvletSetupProfile`, then that Settings → Model library → Train shows the Install
  profile card with both sizes, and that switching writes `orvletSetupProfile` to `setting.json`.
  Not rerun after the retune.

## Not run

- A packaged installer (`.dmg`/`.pkg`) profile screen: Orvlet has no separate installer UI; the
  first-run dialog is the install surface.
- Removing an existing Python environment when switching to Chat only (not part of the row; deletion
  stays explicit in the add-on card).

## Sources

- Unsloth release `v0.1.910-beta` (released 2026-10-23):
  <https://github.com/unslothai/unsloth/releases/tag/v0.1.910-beta>.
