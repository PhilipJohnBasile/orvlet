# Skill curator

## Goal

Help the user keep their skills tidy: see how often each installed skill was used, find
duplicates and overlapping skills, get suggestions to disable skills that are not used, and turn
a successful task into a new skill that the user reviews before it is saved. Everything is local:
no network request is made and nothing is disabled or saved without the user pressing a button.

## Usage counts

- When the agent loads a skill with the Skill tool successfully, it records the use in
  `<storage root>/skill-usage.json` (`@orvlet/shared/skill-curator`):

  ```json
  { "version": 1, "since": 1790000000000,
    "skills": { "/abs/path/SKILL.md": { "name": "deploy", "count": 3, "lastUsedAt": 1790000500000 } } }
  ```

  The key is the skill file's path (the identity of an installed skill; two skills may share a
  name). `since` is when counting started (the file's creation).
- Written by the agent process (a decorator around the skill port in bootstrap): read, update and
  replace atomically (temporary file and rename), serialized within the process. Two agent
  processes loading skills at the same moment may lose one count; counts are therefore described
  as approximate. At most 2,000 entries are kept (least recently used dropped).
- Only the path, name, count and time are stored. Nothing is sent anywhere; the file is not part
  of any upload.
- Uses before this feature existed are not known; the page says "Counted since <date>".

## Findings

`analyzeSkills(skills, usage, now)` (pure):

- **Duplicates**: two or more skills with the same name (ignoring case) in different locations
  (project, user, plugin, inherited). The page names the locations and suggests keeping one.
- **Overlaps**: pairs of enabled skills whose descriptions are similar: Jaccard similarity of
  their word sets (lower case, words of at least 4 letters, common words removed) of at least
  0.5, or one name contained in the other. At most 20 pairs, highest similarity first.
- **Unused**: enabled skills with no recorded use when counting has run for at least 30 days, or
  whose last use is more than 90 days ago. Plugin skills are listed but their suggestion says to
  disable the plugin's skill in the plugin's settings.

## Settings

Settings → **Skills** gets a **Skill curator** card above the skill list (active workspace):

- A table of installed skills: name, location, **Uses**, **Last used** ("Never"), sortable by
  uses.
- **Duplicates**, **May overlap** and **Not used recently** groups. Each unused or duplicate
  skill has **Disable**, which calls the existing `ISkillsService.setEnabled` (the same switch as
  the skill list); nothing is disabled automatically.
- **Create a skill from a task**: the latest completed local tasks of the active project (at most
  5) with **Turn into skill…**, which starts the existing requested review
  (`specs/skill-suggestions.md`, "Requested review"). The suggestion card shows the proposed
  `SKILL.md` as a diff; nothing is written until **Save skill**.

## Skills check: context cost and one-step disable (row 1769)

The curator card is also the skills check. Above the table it says how much the enabled skills add
to every task and how much of that the unused ones account for ("12 enabled skills add about 2.4k
tokens to every task; 3 are unused (about 310 tokens)"), and the table has two more columns:

- **Last 30 days**: uses inside the last 30 days. The usage file keeps the times of each skill's
  latest 50 uses (`recent`); a file written before that has none, so those uses show as 0 until the
  skill is used again. The all-time count and "Last used" are unchanged.
- **Context cost**: `N always, M when loaded`. N estimates the tokens the skill's name and
  description add to every task while it is enabled; M estimates what its full text adds when the
  agent loads it. Both are about four characters a token, shown as estimates, never as a bill.
  A disabled skill costs nothing and adds nothing to the total.
- **Disable N unused skills** disables every skill under "Not used recently" (the same rule as
  before: never used after 30 days of counting, or not used for 90 days) with the same
  `ISkillsService.setEnabled` as the single **Disable** button. It runs on the button press only;
  a skill that cannot be disabled is named in the result and the others are still disabled.

## Verification

- `tests/skill-curator.test.ts`: usage file validation and recording (count, last
  use, the entry limit), duplicates across locations, overlap similarity and its threshold, the
  unused rules (30 days of counting, 90 days since last use), and that nothing in the module
  performs I/O.
- `tests/skill-curator.test.ts` also covers the recent-use window, the cost estimates and totals,
  and a usage file without recent uses; `packages/ui/test/skillCuratorCostAndBulkDisable.test.ts`
  the totals line, the table cells and the one-step disable (with one failure reported).
- `apps/orvlet-cli/packages/bootstrap/test/agent-customization-e2e.test.ts`: a Skill tool call
  records one use in the storage root.
