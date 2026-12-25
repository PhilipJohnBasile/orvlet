# Chart tool (row 2382)

Models can draw a chart as a self-contained SVG file inside the workspace through the normal Edit
approval, instead of pasting markup into the reply.

## Input and output

Input: `{ title?, kind: "bar" | "line" | "pie", data: [{ label, value }], path?, width?, height? }`.
`data` holds 1 to 50 labelled finite numbers. A pie chart needs values of zero or more and at least
one above zero. `path` is a workspace-relative SVG file; it defaults to
`charts/<slug of the title>.svg` and gets `.svg` appended when missing. Width defaults to 720 and
height to 420 (320–2000 by 240–1200).

Output: `{ path, kind, points, bytes }` where `path` is the workspace-relative file that was
written.

## Rendering

`apps/orvlet-cli/packages/core/src/tool/chart.ts` is pure: no clock, randomness or font lookup, so
the same input always writes the same bytes. The SVG has a white background, the escaped title,
grid lines with values, a zero baseline, and one bar or line per point (or pie slices with a
legend). Labels are escaped and shortened to 18 characters; negative values keep a zero baseline.
Colours come from a fixed eight-colour palette.

## Writing and approvals

The handler resolves the path through the same contained workspace write as the security tools
(inside the workspace, no symlink escape, no secret path), writes atomically with parents created,
and returns the shown relative path. It declares `permission: "edit"`, `needsApproval: true` and
`ruleKey: "Edit"`, so the user approves it exactly like a file edit; the approval reviewer's file
write table names its `path` field. It is in the Compact tool set and asks in Plan mode.

## Verification

- `apps/orvlet-cli/packages/core/test/chart.row2382.test.ts`: deterministic bytes for all three
  kinds, escaping, long labels, negative values, and every input rule.
- `tests/fixtures/image-chart-tools.row2382.mjs`: a real model/tool run writes a chart through the
  approval prompt and the file is read back from the workspace.
