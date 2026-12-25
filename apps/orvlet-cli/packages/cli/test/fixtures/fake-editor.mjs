// A fake $EDITOR for the external-editor tests: appends a line to the file it is given (or rewrites it
// from FAKE_EDITOR_REPLACE), records the file's initial text, and exits with FAKE_EDITOR_EXIT.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const path = process.argv.at(-1);
if (process.env.FAKE_EDITOR_RECORD) writeFileSync(process.env.FAKE_EDITOR_RECORD, readFileSync(path, "utf8"));
if (process.env.FAKE_EDITOR_REPLACE !== undefined) writeFileSync(path, process.env.FAKE_EDITOR_REPLACE);
else appendFileSync(path, process.env.FAKE_EDITOR_APPEND ?? "edited by fake editor\n");
process.exit(Number(process.env.FAKE_EDITOR_EXIT ?? 0));
