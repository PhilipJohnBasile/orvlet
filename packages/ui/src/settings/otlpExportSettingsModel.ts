// Draft model of Settings → Diagnostics → OpenTelemetry export (row 3129).
import type { OtlpExportSettingsView, OtlpExportSignal } from "@orvlet/shared/otlp-export";

export interface HeaderDraft {
  name: string;
  value: string;
  hasValue: boolean;
}

export interface EndpointDraft {
  key: string;
  id?: string;
  signal: OtlpExportSignal;
  url: string;
  headers: HeaderDraft[];
}

let nextDraftKey = 0;

export function draftKey(): string {
  nextDraftKey += 1;
  return `endpoint-draft-${nextDraftKey}`;
}

export function toDrafts(view: OtlpExportSettingsView): EndpointDraft[] {
  return view.endpoints.map((endpoint) => ({
    key: endpoint.id,
    id: endpoint.id,
    signal: endpoint.signal,
    url: endpoint.url,
    headers: endpoint.headers.map((header) => ({
      name: header.name,
      value: "",
      hasValue: header.hasValue,
    })),
  }));
}
