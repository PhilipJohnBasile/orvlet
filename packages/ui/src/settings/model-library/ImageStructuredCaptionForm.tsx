/**
 * The JSON-caption form of the Images panel (row 2653; specs/orvlet-engine-images.md, "Structured
 * JSON captions"). It is drawn from the schema the chosen image model reports and edits a plain
 * value tree; the panel prunes, validates and sends it (`buildCaptionPrompt`). Nothing here knows a
 * model: every field, choice and limit comes from the schema.
 */
import { PlusIcon, Trash2Icon } from "lucide-react";
import type { CaptionProblem, CaptionSchema } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";

const UNSET = "__unset__";

function titleOf(schema: CaptionSchema, key: string): string {
  return schema.title ?? key.replace(/[_-]+/gu, " ").replace(/^./u, (letter) => letter.toUpperCase());
}

function problemsFor(problems: readonly CaptionProblem[], path: string): CaptionProblem[] {
  return problems.filter((problem) => problem.path === path);
}

interface FieldProps {
  schema: CaptionSchema;
  name: string;
  path: string;
  value: unknown;
  required: boolean;
  disabled: boolean;
  problems: readonly CaptionProblem[];
  onChange: (value: unknown) => void;
}

function FieldProblems({ problems, path }: { problems: readonly CaptionProblem[]; path: string }) {
  const own = problemsFor(problems, path);
  if (!own.length) return null;
  return (
    <p role="alert" className="text-ui-xs text-destructive" data-testid={`images-caption-problem-${path}`}>
      {own.map((problem) => problem.message).join(" ")}
    </p>
  );
}

function Field({ schema, name, path, value, required, disabled, problems, onChange }: FieldProps) {
  const title = `${titleOf(schema, name)}${required ? " (required)" : ""}`;
  const testId = `images-caption-field-${path}`;
  if (schema.type === "object") {
    const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    const requiredKeys = new Set(schema.required ?? []);
    return (
      <fieldset className="space-y-2 rounded-md border border-border px-3 py-2" data-testid={`images-caption-group-${path}`}>
        <legend className="px-1 text-ui-sm font-medium text-foreground">{title}</legend>
        {schema.description ? <p className="text-ui-xs text-foreground-subtle">{schema.description}</p> : null}
        {Object.entries(schema.properties ?? {}).map(([key, child]) => (
          <Field key={key} schema={child} name={key} path={path ? `${path}.${key}` : key} value={record[key]}
            required={requiredKeys.has(key)} disabled={disabled} problems={problems}
            onChange={(next) => onChange({ ...record, [key]: next })} />
        ))}
        <FieldProblems problems={problems} path={path} />
      </fieldset>
    );
  }
  if (schema.type === "array") {
    const rows = Array.isArray(value) ? value : [];
    const full = schema.maxItems !== undefined && rows.length >= schema.maxItems;
    const itemSchema = schema.items ?? { type: "string" as const };
    return (
      <fieldset className="space-y-2 rounded-md border border-border px-3 py-2" data-testid={`images-caption-list-${path}`}>
        <legend className="px-1 text-ui-sm font-medium text-foreground">{title}</legend>
        {schema.description ? <p className="text-ui-xs text-foreground-subtle">{schema.description}</p> : null}
        {rows.map((row, index) => (
          <div key={index} className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <Field schema={itemSchema} name={`${titleOf(schema, name)} ${index + 1}`} path={`${path}[${index}]`} value={row}
                required={false} disabled={disabled} problems={problems}
                onChange={(next) => onChange(rows.map((existing, position) => (position === index ? next : existing)))} />
            </div>
            <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${titleOf(schema, name)} ${index + 1}`}
              data-testid={`images-caption-remove-${path}[${index}]`} disabled={disabled}
              onClick={() => onChange(rows.filter((_, position) => position !== index))}>
              <Trash2Icon aria-hidden="true" />
            </Button>
          </div>
        ))}
        <Button type="button" size="sm" variant="outline" disabled={disabled || full} data-testid={`images-caption-add-${path}`}
          onClick={() => onChange([...rows, itemSchema.type === "object" ? {} : itemSchema.type === "array" ? [] : ""])}>
          <PlusIcon aria-hidden="true" />
          Add {titleOf(schema, name).toLowerCase()} entry
        </Button>
        <FieldProblems problems={problems} path={path} />
      </fieldset>
    );
  }
  if (schema.type === "boolean") {
    return (
      <div className="space-y-1">
        <label className="flex items-center gap-2 text-ui-sm text-foreground">
          <Checkbox checked={value === true} disabled={disabled} data-testid={testId} aria-label={title}
            onCheckedChange={(checked) => onChange(checked === true)} />
          {title}
        </label>
        <FieldProblems problems={problems} path={path} />
      </div>
    );
  }
  if (schema.enum) {
    return (
      <div className="space-y-1">
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          {title}
          <Select value={value === undefined || value === "" ? UNSET : String(value)} disabled={disabled}
            onValueChange={(next) => onChange(next === UNSET ? undefined : schema.type === "string" ? next : Number(next))}>
            <SelectTrigger aria-label={title} data-testid={testId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={UNSET}>Not set</SelectItem>
              {schema.enum.map((choice) => <SelectItem key={String(choice)} value={String(choice)}>{String(choice)}</SelectItem>)}
            </SelectContent>
          </Select>
        </label>
        <FieldProblems problems={problems} path={path} />
      </div>
    );
  }
  const numeric = schema.type === "number" || schema.type === "integer";
  const long = !numeric && (schema.maxLength ?? 0) > 160;
  return (
    <div className="space-y-1">
      <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
        {title}
        {long ? (
          <Textarea value={typeof value === "string" ? value : ""} disabled={disabled} aria-label={title} data-testid={testId}
            maxLength={schema.maxLength} className="min-h-16" onChange={(event) => onChange(event.target.value)} />
        ) : (
          <Input value={value === undefined || value === null ? "" : String(value)} disabled={disabled} aria-label={title}
            data-testid={testId} inputMode={numeric ? "decimal" : undefined} maxLength={schema.maxLength}
            onChange={(event) => {
              const text = event.target.value;
              // A number field keeps text that is not a number yet, so validation can say so.
              onChange(numeric && text.trim() !== "" && Number.isFinite(Number(text)) ? Number(text) : text);
            }} />
        )}
      </label>
      {schema.description ? <p className="text-ui-xs text-foreground-subtle">{schema.description}</p> : null}
      <FieldProblems problems={problems} path={path} />
    </div>
  );
}

export function ImageStructuredCaptionForm({ schema, value, onChange, problems, disabled }: {
  schema: CaptionSchema;
  value: unknown;
  onChange: (value: unknown) => void;
  problems: readonly CaptionProblem[];
  disabled: boolean;
}) {
  const root = problemsFor(problems, "");
  return (
    <div className="space-y-2" data-testid="images-caption-form">
      <Field schema={{ ...schema, title: schema.title ?? "Caption" }} name="caption" path="" value={value}
        required={false} disabled={disabled} problems={problems.filter((problem) => problem.path !== "")} onChange={onChange} />
      {root.length ? <p role="alert" className="text-ui-xs text-destructive" data-testid="images-caption-problem-root">{root.map((problem) => problem.message).join(" ")}</p> : null}
    </div>
  );
}
