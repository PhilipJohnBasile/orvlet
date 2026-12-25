---
name: xlsx
description: "Use to create an Excel workbook (.xlsx) with the CreateDocument tool: sheets of values and formulas with a bold frozen header row. Works offline; the user can preview it in Orvlet."
when_to_use: "The user asks for a spreadsheet, an Excel file, a .xlsx, or tabular data to open in Excel or Numbers."
---

# Excel workbooks (.xlsx)

Use `CreateDocument` with a `.xlsx` path and `sheets`:

```json
{
  "file_path": "data/budget.xlsx",
  "sheets": [
    {
      "name": "Budget",
      "rows": [
        ["Item", "Q1", "Q2", "Total"],
        ["Design", 4000, 6000, "=SUM(B2:C2)"],
        ["Ads", 2500, 2500, "=SUM(B3:C3)"],
        ["Total", "=SUM(B2:B3)", "=SUM(C2:C3)", "=SUM(D2:D3)"]
      ]
    }
  ]
}
```

- Cells are strings, numbers, booleans or `null`. Write numbers as JSON numbers (not `"4,000"`),
  so they sum. A string starting with `=` is a formula in A1 notation; it is stored, not computed,
  and Excel or Numbers calculates it when the file opens.
- The first row is bold and frozen; pass `"header": false` for a sheet without a header row.
- Sheet names are cut to 31 characters and made unique. Up to 50 sheets and 10,000 rows × 200
  columns per sheet.
- An existing file is refused unless `"overwrite": true` (only with consent). `Read` of the
  workbook shows the cached values of formulas only after a spreadsheet program saved it.
- Not covered: number formats, charts, colors, merged cells, pivot tables. If the user needs them
  and `python3 -c "import openpyxl"` succeeds, you may use `openpyxl` through `Bash` (normal
  approval); never install anything without being asked.
