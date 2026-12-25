import { ipcRenderer } from "electron";
import {
  FontLibraryChannels as channels,
  fontFileDataSchema,
  fontImportCandidateSchema,
  fontLibraryListSchema,
  type LocalFontLibrary,
} from "@orvlet/shared/open-weight-fonts";

export const fontLibraryBridge: LocalFontLibrary = {
  list: async () => fontLibraryListSchema.parse(await ipcRenderer.invoke(channels.List)),
  read: async (id) =>
    fontFileDataSchema.nullable().parse(await ipcRenderer.invoke(channels.Read, id)),
  install: (id) => ipcRenderer.invoke(channels.Install, id),
  pickImport: async () =>
    fontImportCandidateSchema.nullable().parse(await ipcRenderer.invoke(channels.PickImport)),
  finishImport: (token, accept) => ipcRenderer.invoke(channels.FinishImport, token, accept),
  remove: (id) => ipcRenderer.invoke(channels.Remove, id),
  reveal: (id) => ipcRenderer.invoke(channels.Reveal, id),
  showFolder: () => ipcRenderer.invoke(channels.ShowFolder),
  onChange: (handler) => {
    const listener = () => handler();
    ipcRenderer.on(channels.Changed, listener);
    return () => ipcRenderer.removeListener(channels.Changed, listener);
  },
};
