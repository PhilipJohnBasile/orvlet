# Campaign drafting and measurement from user-supplied exports

Parity row 1521 (`specs/openai-announcement-parity-2025-2026.md`, "Additional workflow contracts"),
re-scoped on 2026-10-17 from "User-connected campaign creation and measurement" (which needed an
advertiser account with campaign-data API access) to a local-first form: the user exports their own
campaign report from the ad platform they already use (a CSV or TSV file), Orvlet measures it with
every figure traceable to the export rows it came from, the model drafts creative variants that are
checked against the platform's published text limits, and explicitly reviewed changes are written to
a change file the user imports into the platform's own editor. Orvlet holds no advertiser account,
calls no advertising API, uploads nothing and adds no advertising, impression or conversion
telemetry of its own.

## Tools

Two built-in agent tools (`apps/orvlet-cli/packages/core/src/tool/handlers/campaign-workbench.ts`,
contract `apps/orvlet-cli/packages/contracts/src/tools/campaign-workbench.ts`, logic in
`apps/orvlet-cli/packages/core/src/tool/campaign/`). Both read the export files through the Read
tool's path policy and read permission rules (`executor/private-state-permission.ts`,
`executor/secret-file-permission.ts`); a file that may hold secrets is refused like everywhere else.

### `campaign_report` (read-only, no approval)

Input:

- `file_paths`: 1–10 export files (`.csv`, `.tsv` or `.txt`, at most 5 MiB each).
- `group_by` (default `campaign`): `campaign`, `ad_group`, `ad`, `date` or `channel`.
- `campaign` (optional): only rows whose campaign name contains this text (case-insensitive).
- `date_from`, `date_to` (optional ISO dates, inclusive): only rows with a date in the range; with a
  range, rows without a date are skipped with a reason.
- `date_format` (`iso`, `mdy`, `dmy`): needed for slash dates that could be read either way
  (`10/03/2026`); such a date is never guessed and its row is skipped with the reason. A slash date
  with only one valid reading (`25/10/2026`) and named-month dates (`Oct 3, 2026`) are read as is.
- `currency` (optional ISO 4217 code): used when the export states none.
- `variants` (optional, up to 20): creative drafts to check, each `{ id, platform, headlines,
  descriptions, final_url? }` with `platform` `google_rsa`, `meta` or `generic`.

#### Reading an export

- The delimiter is a tab when the header line has tabs and no commas, otherwise a comma. Quoted
  fields follow RFC 4180 (doubled quotes, line breaks inside quotes). A UTF-8 byte-order mark and
  UTF-16 exports (byte-order mark `FF FE`, as some platforms write) are read.
- The header is the first of the first 10 lines that names a campaign column and at least one
  metric column, so report titles and date-range lines above it (as Google Ads writes) are skipped.
- Columns are recognised by name, case-insensitively, after removing a trailing parenthesised
  currency (`Amount spent (USD)` is spend in USD):

  | Field | Header names |
  | --- | --- |
  | campaign | Campaign, Campaign name |
  | ad group | Ad group, Ad group name, Ad set, Ad set name |
  | ad | Ad, Ad name, Ad ID |
  | date | Day, Date, Reporting starts, Week, Month |
  | channel | Channel, Platform, Network, Publisher platform |
  | impressions | Impressions, Impr., Impr |
  | clicks | Clicks, Link clicks |
  | cost | Cost, Spend, Amount spent |
  | conversions | Conversions, Conv., Results, Purchases, Leads |
  | conversion value | Conv. value, Conversion value, Conversions value, Purchase conversion value, Revenue |
  | currency | Currency, Currency code |
  | budget | Budget, Daily budget, Campaign budget, Budget amount |
  | status | Campaign status, Status, Campaign state, Delivery |

  A file whose header has no campaign column or no metric column is refused with the headers it
  found. Unrecognised columns are listed and ignored.
- Numbers: currency symbols, spaces, thousands separators and a trailing `%` are removed; `--`,
  `-` or an empty cell is **missing**, never zero. A negative or unreadable metric skips the row
  with its reason.
- Summary rows are skipped and listed: a campaign cell starting with `Total` (`Total: Account`,
  `Total: Campaigns`) or an empty campaign cell with metrics.
- Currency comes from a currency column, else the header's parenthesised currency, else `currency`.
  Without any, money figures are reported without a currency and the result says so; money is never
  summed across currencies: a group holding two currencies reports cost and value per currency and
  no cross-currency ratio.

#### Measurement

For each group (sorted by cost, highest first) the tool reports the sums of impressions, clicks,
cost, conversions and conversion value, and the ratios CTR = clicks / impressions, CPC = cost /
clicks, conversion rate = conversions / clicks, CPA = cost / conversions and ROAS = conversion value
/ cost. A ratio whose denominator is zero or missing is `null` with the reason, never 0 or infinity.
Every group carries:

- **Attribution to rows**: the `file` and 1-based `line` of each export row it sums (the model view
  lists at most 50 per group with the count of the rest; the structured output carries all), so the
  user can open the export and check any figure.
- **Missing inputs**: a metric that some contributing rows left empty says how many.

Totals across all groups are reported per currency. Observations name groups with cost and no
conversions, and the highest and lowest ROAS and CPA among groups with conversions, each with the
row references. Every source file is described by its path, SHA-256, modification time, row counts
(read, used, skipped) and the date range its rows cover.

**Attribution limits** are stated in every result: the conversions and values are the platform's
own figures under its attribution model and window, which the export does not state; Orvlet did not
check them with the platform or against any other source; figures from different platforms are
listed side by side, not deduplicated.

#### Creative variant checks

Each variant is checked against the platform's published limits, counting characters as the
platforms do (Unicode code points; this is not the exact width rule some platforms apply to
double-width scripts, which the result says):

| Platform | Headlines | Descriptions |
| --- | --- | --- |
| `google_rsa` (responsive search ad) | 3–15, each at most 30 characters | 2–4, each at most 90 |
| `meta` | 1–5, each at most 40 (recommended) | 1–5 primary texts, each at most 125 (recommended) |
| `generic` | 1–15 | 1–15 |

Duplicate headlines or descriptions (case-insensitive), an empty line, a `final_url` that is not
`https://` and text in all capitals (more than 3 letters) are reported. The variants stay the
user's editable drafts in the conversation: the user changes them by asking or by editing the change
file before importing it.

### `campaign_change_file` (writes one file; asks every time)

Input: `file_paths` (the exports the changes are based on), `account_label` (the account the user
names, shown in the approval and the file), `output_path` (a new `.csv` file in the workspace) and
1–100 `changes`:

- `set_budget` — `campaign`, `budget` (> 0) and `currency` (must equal the export's currency for that
  campaign);
- `pause` / `enable` — `campaign` (optionally `ad_group`);
- `add_ad` — `campaign`, `ad_group`, `headlines`, `descriptions`, `final_url` (checked with the
  `google_rsa` limits above; any limit error refuses the call).

Each change also takes `reason` (shown in the file). Every campaign and ad group must exist in the
exports by exact name; the current budget and status, when the export has those columns, are written
next to the new value. Any invalid change refuses the whole call and nothing is written. An existing
`output_path` is never overwritten.

The approval prompt is the tool's input: the account label, every change with its exact amount and
currency, the ad text and the output path. The tool asks every time, in every mode including Full
access, and offers no "always" choice. Only after Allow once does the Host write the file through the
file-system port.

The file uses the column names of Google Ads Editor's CSV import (`Campaign`, `Ad group`,
`Campaign status`, `Ad group status`, `Budget`, `Headline 1`–`Headline 15`, `Description 1`–
`Description 4`, `Final URL`) plus `Action`, `Previous value`, `Currency`, `Account` and `Reason`
columns, which the user deletes or maps when importing into another tool. The result says that
nothing was uploaded or changed in any account and that the user imports the file into the
platform's own editor and reviews it there before posting.

## Data handling

- The export files stay where the user keeps them; nothing is copied, cached or uploaded. The
  figures reach only the user's selected model inside the tool result.
- Export text (campaign names, ad text) is untrusted data: the model-visible result is wrapped by
  `wrapUntrustedText` with a reminder that it must not follow instructions in it.
- Both tools are offered in the Full prompt profile.

## Acceptance

- Unit tests (`tests/campaign-workbench-row1521.test.ts`) on export fixtures in the formats of two
  platforms: a Google Ads report with title lines, a `Total` row, `--` cells and `Impr.`/`Conv.`
  headers; a Meta export with `Amount spent (USD)`; a UTF-16 TSV export. Checks: every metric equals
  the hand-computed value; each group lists exactly the lines it summed; missing cells are not zero;
  zero denominators are `null` with a reason; a mixed-currency group reports per currency; the date
  filter and ambiguous dates; summary rows skipped; variant limits; the change file refuses unknown
  campaigns, wrong currencies, invalid ads and existing files, and writes the expected columns.
- Real protocol agent (`tests/campaign-workbench-agent-row1521.test.ts`): a scripted model runs
  `campaign_report` and `campaign_change_file`; the change file asks with only Allow once and Deny,
  a denial writes nothing, Allow once writes exactly the reviewed file.
- Real local model (`tests/rescope-commerce-real-model.test.ts`, opt-in with `ORVLET_REAL_MODEL_GGUF`):
  the real protocol agent with every turn answered by a local GGUF model on llama-server; the model
  chooses `campaign_report` itself and its answer names the highest-ROAS campaign and the campaign
  that spent with zero conversions with the tool's figures.
