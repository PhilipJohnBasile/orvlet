import { useId } from "react";
import { outputSchemaProblem, type JsonSchemaObject } from "@orvlet/shared/run-output";
import { Textarea } from "@/components/ui/textarea.js";

export function parseOutputSchemaField(
  text: string,
): { schema?: JsonSchemaObject; problem?: string } {
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { problem: error instanceof Error ? `Invalid JSON. ${error.message}` : "Invalid JSON." };
  }
  const problem = outputSchemaProblem(value);
  return problem ? { problem } : { schema: value as JsonSchemaObject };
}

export function OutputSchemaField({
  value,
  onChange,
  problem,
  testId,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  problem?: string;
  testId: string;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-ui-base text-foreground">Output schema (optional)</label>
      <Textarea
        id={id}
        data-testid={testId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        spellCheck={false}
        className="h-28 resize-y font-mono text-ui-sm md:text-ui-sm"
        aria-invalid={Boolean(problem)}
        aria-describedby={problem ? `${id}-problem` : `${id}-help`}
      />
      <p id={`${id}-help`} className="text-ui-sm text-foreground-subtle">
        Enter a JSON Schema object up to 32 KB. Leave blank to clear it.
      </p>
      {problem ? <p id={`${id}-problem`} role="alert" className="text-ui-sm text-destructive">{problem}</p> : null}
    </div>
  );
}
