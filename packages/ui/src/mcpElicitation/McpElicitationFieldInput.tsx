// Field renderer for MCP server and secret-request elicitation forms (specs/mcp-elicitation.md,
// specs/agent-secret-requests.md). Extracted from McpElicitationForm.tsx for file size.
import type { McpElicitationField } from "@orvlet/shared/mcp-elicitation";
import type { SecretProvider } from "@orvlet/shared/secret-providers";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { mcpElicitationInputType } from "./mcpElicitationFormModel.js";
import { SecretRequestTextControl } from "./SecretRequestCardControls.js";

export function McpElicitationFieldInput({
  id,
  field,
  value,
  isSecretRequest,
  referenceMode,
  referenceValue,
  secretProviders,
  error,
  disabled,
  requiredLabel,
  secretWarning,
  noChoiceLabel,
  onChange,
  onToggleReferenceMode,
  onChangeReference,
  onBlur,
}: {
  id: string;
  field: McpElicitationField;
  value: string | boolean | string[] | undefined;
  isSecretRequest: boolean;
  referenceMode: boolean;
  referenceValue: string;
  secretProviders: readonly SecretProvider[];
  error?: string;
  disabled: boolean;
  requiredLabel: string;
  secretWarning: string;
  noChoiceLabel: string;
  onChange: (value: string | boolean | string[]) => void;
  onToggleReferenceMode: (next: boolean) => void;
  onChangeReference: (next: string) => void;
  onBlur: () => void;
}) {
  const errorId = `${id}-error`;
  const describedBy = [field.description ? `${id}-description` : undefined, error ? errorId : undefined]
    .filter(Boolean)
    .join(" ");
  const label = (
    <span className="text-ui-base font-medium text-foreground">
      {field.title}
      {field.required ? <span className="ml-1 text-ui-sm text-foreground-subtle">({requiredLabel})</span> : null}
    </span>
  );
  const description =
    field.description || field.sensitive ? (
      <span id={`${id}-description`} className="text-ui-sm text-foreground-subtle">
        {field.description}
        {field.sensitive ? (
          <span className="block text-warning" data-testid="mcp-elicitation-secret-warning">
            {secretWarning}
          </span>
        ) : null}
      </span>
    ) : null;
  const errorLine = error ? (
    <span id={errorId} role="alert" className="text-ui-sm text-destructive">
      {error}
    </span>
  ) : null;

  if (field.kind === "boolean") {
    return (
      <div className="flex flex-col gap-1" data-field={field.name}>
        <label htmlFor={id} className="flex items-center gap-2">
          <Checkbox
            id={id}
            checked={value === true}
            disabled={disabled}
            aria-describedby={describedBy || undefined}
            onCheckedChange={(checked) => onChange(checked === true)}
            onBlur={onBlur}
          />
          {label}
        </label>
        {description}
        {errorLine}
      </div>
    );
  }
  if (field.kind === "choice" || field.kind === "multiChoice") {
    const selected = Array.isArray(value) ? value : typeof value === "string" && value !== "" ? [value] : [];
    return (
      <fieldset
        className="flex flex-col gap-1"
        data-field={field.name}
        aria-describedby={describedBy || undefined}
        onBlur={onBlur}
      >
        <legend className="mb-1">{label}</legend>
        {description}
        <div role={field.kind === "choice" ? "radiogroup" : "group"} className="flex flex-col gap-1">
          {field.kind === "choice" && !field.required ? (
            <label className="flex items-center gap-2 text-ui-base text-foreground-subtle">
              <input
                type="radio"
                name={id}
                value=""
                checked={selected.length === 0}
                disabled={disabled}
                onChange={() => onChange("")}
              />
              {noChoiceLabel}
            </label>
          ) : null}
          {field.options.map((option) =>
            field.kind === "choice" ? (
              <label key={option.value} className="flex items-center gap-2 text-ui-base text-foreground">
                <input
                  type="radio"
                  name={id}
                  value={option.value}
                  checked={selected.includes(option.value)}
                  disabled={disabled}
                  onChange={() => onChange(option.value)}
                />
                {option.label}
              </label>
            ) : (
              <label key={option.value} className="flex items-center gap-2 text-ui-base text-foreground">
                <Checkbox
                  checked={selected.includes(option.value)}
                  disabled={disabled}
                  onCheckedChange={(checked) =>
                    onChange(
                      checked === true
                        ? [...selected, option.value]
                        : selected.filter((entry) => entry !== option.value),
                    )
                  }
                />
                {option.label}
              </label>
            ),
          )}
        </div>
        {errorLine}
      </fieldset>
    );
  }
  if (field.kind === "text" && field.sensitive) {
    return (
      <div className="flex flex-col gap-1" data-field={field.name}>
        <label htmlFor={id}>{label}</label>
        {description}
        <SecretRequestTextControl
          id={id}
          fieldName={field.name}
          fieldTitle={field.title}
          placeholder={field.placeholder}
          maxLength={field.maxLength}
          value={typeof value === "string" ? value : ""}
          disabled={disabled}
          invalid={Boolean(error)}
          describedBy={describedBy || undefined}
          allowReferenceMode={isSecretRequest}
          referenceMode={referenceMode}
          referenceValue={referenceValue}
          secretProviders={secretProviders}
          onChangeValue={(next) => onChange(next)}
          onToggleReferenceMode={onToggleReferenceMode}
          onChangeReference={onChangeReference}
          onBlur={onBlur}
        />
        {errorLine}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1" data-field={field.name}>
      <label htmlFor={id}>{label}</label>
      {description}
      <Input
        id={id}
        type={mcpElicitationInputType(field)}
        value={typeof value === "string" ? value : ""}
        disabled={disabled}
        {...(field.kind === "text" && field.placeholder ? { placeholder: field.placeholder } : {})}
        // Server forms are not secret stores: never autofill them.
        autoComplete="off"
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
        {...(field.kind === "number"
          ? {
              step: field.integer ? 1 : "any",
              ...(field.minimum !== undefined ? { min: field.minimum } : {}),
              ...(field.maximum !== undefined ? { max: field.maximum } : {}),
            }
          : field.kind === "text" && field.maxLength !== undefined
            ? { maxLength: field.maxLength }
            : {})}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
      />
      {errorLine}
    </div>
  );
}
