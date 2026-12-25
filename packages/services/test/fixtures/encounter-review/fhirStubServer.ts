// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A small in-process FHIR R4 read server on 127.0.0.1 for encounter review tests (row 1535). It keeps
// versioned synthetic resources, answers reads and the encounter/code searches the connector uses,
// records every request method, and answers anything other than GET with 405.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { SyntheticResource } from "./syntheticRecords.js";

export interface FhirStub {
  baseUrl: string;
  methods: string[];
  urls: string[];
  /** Replaces a resource as a new version (the test harness editing the record, not Orvlet). */
  put(resource: SyntheticResource): void;
  remove(type: string, id: string): void;
  close(): Promise<void>;
}

function encounterRefs(resource: SyntheticResource): string[] {
  if (resource.resourceType === "DocumentReference") {
    return ((resource.context as { encounter?: Array<{ reference?: string }> } | undefined)?.encounter ?? []).map((entry) => entry.reference ?? "");
  }
  return [(resource.encounter as { reference?: string } | undefined)?.reference ?? ""];
}

export async function startFhirStub(resources: SyntheticResource[]): Promise<FhirStub> {
  const store = new Map<string, { resource: SyntheticResource; version: number }>();
  const put = (resource: SyntheticResource) => {
    const key = `${resource.resourceType}/${resource.id}`;
    const version = (store.get(key)?.version ?? 0) + 1;
    store.set(key, { resource: structuredClone(resource), version });
  };
  for (const resource of resources) put(resource);
  const methods: string[] = [];
  const urls: string[] = [];
  const withMeta = (entry: { resource: SyntheticResource; version: number }) => ({ ...entry.resource, meta: { versionId: String(entry.version), lastUpdated: "2026-10-18T00:00:00Z" } });

  const server: Server = createServer((request, response) => {
    methods.push(request.method ?? "");
    urls.push(request.url ?? "");
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/fhir+json" });
      response.end(JSON.stringify(body));
    };
    if (request.method !== "GET") return send(405, { resourceType: "OperationOutcome", issue: [{ severity: "error", code: "not-supported" }] });
    const url = new URL(request.url ?? "/", "http://stub");
    const path = url.pathname.replace(/^\/fhir\/?/u, "");
    const [type, id] = path.split("/");
    if (type && id) {
      const entry = store.get(`${type}/${id}`);
      return entry ? send(200, withMeta(entry)) : send(404, { resourceType: "OperationOutcome", issue: [{ severity: "error", code: "not-found" }] });
    }
    const encounter = url.searchParams.get("encounter");
    const codes = url.searchParams.get("code")?.split(",") ?? null;
    const matches = [...store.values()].filter(({ resource }) => {
      if (resource.resourceType !== type) return false;
      if (encounter && !encounterRefs(resource).includes(encounter)) return false;
      if (codes) {
        const codings = ((resource.code as { coding?: Array<{ system?: string; code?: string }> } | undefined)?.coding ?? []).map((coding) => `${coding.system}|${coding.code}`);
        if (!codings.some((coding) => codes.includes(coding))) return false;
      }
      return true;
    });
    return send(200, { resourceType: "Bundle", type: "searchset", total: matches.length, entry: matches.map((entry) => ({ resource: withMeta(entry), search: { mode: "match" } })) });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/fhir`,
    methods,
    urls,
    put,
    remove: (type, id) => void store.delete(`${type}/${id}`),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
