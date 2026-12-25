import React from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, IKnowledgeService } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { KnowledgeSection } from "../../packages/ui/src/settings/knowledge/KnowledgeSection.js";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
import { PlatformProvider } from "../../packages/ui/src/hooks/usePlatform.js";
declare global {
  interface Window {
    knowledgeFixture: {
      call(method: string, request: unknown): Promise<unknown>;
      subscribe(callback: (event: unknown) => void): () => void;
      workspace: string;
    };
  }
}
const service = new Proxy(
  {},
  {
    get: (_target, method: string) =>
      method === "onDidChangeCollections"
        ? (callback: (event: unknown) => void) => ({
            dispose: window.knowledgeFixture.subscribe(callback),
          })
        : (request: unknown) => window.knowledgeFixture.call(method, request),
  },
) as IKnowledgeService;
const services = { knowledgeService: service } as IServiceAccessor;
const platform = { canSelectFilePath: false } as IPlatformService;
createRoot(document.getElementById("root")!).render(
  <ServiceProvider services={services}>
    <PlatformProvider platform={platform}>
      <main>
        <h1>Settings → Knowledge · isolated acceptance</h1>
        <KnowledgeSection
          workspacePath={window.knowledgeFixture.workspace}
          workspacePurpose="project"
        />
      </main>
    </PlatformProvider>
  </ServiceProvider>,
);
