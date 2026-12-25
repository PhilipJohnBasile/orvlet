import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type {
  ModelLibraryFolder,
  OrvletEngineModel,
  OrvletEngineSupervisorState,
} from "@orvlet/shared";
import type {
  OrvletChatTemplateAction,
  OrvletChatTemplateEdit,
  OrvletChatTemplateResult,
} from "@orvlet/shared/orvlet-engine-templates";
import { ModelLibraryFolders } from "../../packages/ui/src/settings/model-library/ModelLibraryFolders.js";
import { ChatTemplateEditor } from "../../packages/ui/src/settings/model-library/ChatTemplateEditor.js";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
type Snapshot = {
  folders: ModelLibraryFolder[];
  models: OrvletEngineModel[];
  state: OrvletEngineSupervisorState;
};
declare global {
  interface Window {
    libraryFixture: {
      read(): Promise<Snapshot>;
      save(folders: ModelLibraryFolder[]): Promise<Snapshot>;
      template(
        action: OrvletChatTemplateAction,
        model: string,
        edit?: OrvletChatTemplateEdit,
      ): Promise<OrvletChatTemplateResult>;
    };
  }
}
const services = {
  providerSettingsService: { orvletEngineChatTemplate: window.libraryFixture.template },
} as unknown as IServiceAccessor;
function Fixture() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [editor, setEditor] = useState<OrvletEngineModel | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void window.libraryFixture
      .read()
      .then(setSnapshot)
      .catch((value) => setError(String(value)));
  }, []);
  return (
    <ServiceProvider services={services}>
      <main>
        <h1>Orvlet Model library · isolated native acceptance</h1>
        <p>Real settings storage, Main Engine supervisor, and rebuilt MLX/GGUF runtime.</p>
        {error ? <p role="alert">{error}</p> : null}
        {snapshot ? (
          <>
            <ModelLibraryFolders
              folders={snapshot.folders}
              status={snapshot.state.status?.libraryFolderStatus ?? []}
              supported={snapshot.state.status?.libraryFolders !== undefined}
              scanning={false}
              onSave={async (folders) => setSnapshot(await window.libraryFixture.save(folders))}
              onChoose={async () => {
                throw new Error(
                  "Native folder selection is intentionally not automated by this fixture; roots were registered through the real settings service.",
                );
              }}
              onReveal={async () => {
                throw new Error("Finder is not opened by this isolated fixture.");
              }}
            />
            <section aria-label="Discovered models">
              {snapshot.models.map((model) => (
                <p key={model.id}>
                  <code>{model.id}</code> · {model.kind} · {model.format}{" "}
                  <button data-model={model.id} onClick={() => setEditor(model)}>
                    Edit template
                  </button>
                </p>
              ))}
            </section>
            {editor ? (
              <ChatTemplateEditor
                model={editor}
                onClose={() => setEditor(null)}
                onChanged={() => {}}
              />
            ) : null}
          </>
        ) : (
          <p>Loading real Engine…</p>
        )}
      </main>
    </ServiceProvider>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
