import { contextBridge, ipcRenderer } from "electron";

// The only desktop features the web app can reach. Each call is checked again in the main process.
contextBridge.exposeInMainWorld("orca", {
  chooseFolder: () => ipcRenderer.invoke("orca:choose-folder"),
  inspectFolder: (folder: string) => ipcRenderer.invoke("orca:inspect-folder", folder),
  initGit: (folder: string) => ipcRenderer.invoke("orca:init-git", folder),
  projects: () => ipcRenderer.invoke("orca:projects-list"),
  addProject: (folder: string) => ipcRenderer.invoke("orca:projects-add", folder),
  removeProject: (id: string) => ipcRenderer.invoke("orca:projects-remove", id),
  createRun: (projectId: string, input: unknown) => ipcRenderer.invoke("orca:runs-create", projectId, input),
  version: () => ipcRenderer.invoke("orca:version"),
  setTheme: (theme: string) => ipcRenderer.invoke("orca:set-theme", theme),
  claudeLogin: () => ipcRenderer.invoke("orca:claude-login"),
  keyStatus: (provider: string) => ipcRenderer.invoke("orca:key-status", provider),
  saveKey: (key: string, provider: string) => ipcRenderer.invoke("orca:key-save", key, provider),
  removeKey: (provider: string) => ipcRenderer.invoke("orca:key-remove", provider),
  models: (provider: string) => ipcRenderer.invoke("orca:models", provider),
  saveModel: (provider: string, model: string) => ipcRenderer.invoke("orca:model-save", provider, model),
  clearModel: () => ipcRenderer.invoke("orca:model-clear"),
  runAttach: (runId: string) => ipcRenderer.invoke("orca:run-attach", runId),
  runStart: (input: unknown) => ipcRenderer.invoke("orca:run-start", input),
  runCommand: (command: unknown) => ipcRenderer.invoke("orca:run-command", command),
  runChanges: (input: unknown) => ipcRenderer.invoke("orca:run-changes", input),
  runLand: (input: unknown, action: string) => ipcRenderer.invoke("orca:run-land", input, action),
  /** Returns a function that stops listening. */
  onRunEvent: (listener: (event: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, runEvent: unknown) => listener(runEvent);
    ipcRenderer.on("orca:run-event", handler);
    return () => ipcRenderer.removeListener("orca:run-event", handler);
  },
});
