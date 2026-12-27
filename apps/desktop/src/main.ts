import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  shell,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import path from "node:path";
import { clearActiveModel, keyStatus, listModels, removeKey, saveKey, saveModel } from "./apiKey";
import { closeDb, db } from "./db";
import { initRepo, inspectFolder, isDirectory } from "./folders";
import { closeOpenRuns, importOldRuns } from "./history";
import { PAGE_URL, registerPageScheme, servePage } from "./page";
import { addProject, createRun, listProjects, removeProject } from "./projects";
import {
  attachRun,
  claudeLogin,
  commandRun,
  landRun,
  loadDevKey,
  runChanges,
  startRun,
  stopAllRuns,
  stopRuns,
} from "./runs";
import { useShellPath } from "./shellPath";
import { versionInfo, watchForUpdates } from "./updates";

/** The Vite dev server. An installed app only ever shows its own page. */
const DEV_URL = app.isPackaged ? undefined : process.env.ORCA_DEV_URL;
const IS_MAC = process.platform === "darwin";

/** The app icon, used for the dock in development and for windows on Windows and Linux. */
const ICON = path.join(__dirname, "../assets/icon.png");

/**
 * The window draws its own title bar (`.titlebar` in apps/web/src/index.css) in Orca's colors instead of the
 * system's. Keep these in step with --bg, --panel and --fg there, and the height with --tb.
 */
const TITLE_BAR_HEIGHT = 38;
const CHROME = {
  dark: { background: "#08131c", bar: "#0c1b27", symbols: "#e2edf3" },
  light: { background: "#e9f0f4", bar: "#f4f8fa", symbols: "#0b2130" },
};
const chrome = () => CHROME[nativeTheme.shouldUseDarkColors ? "dark" : "light"];

/** Recolors every window for the current theme. macOS draws its own traffic lights, so only the background. */
function applyChrome() {
  const { background, bar, symbols } = chrome();
  for (const win of BrowserWindow.getAllWindows()) {
    win.setBackgroundColor(background);
    if (!IS_MAC) win.setTitleBarOverlay({ color: bar, symbolColor: symbols, height: TITLE_BAR_HEIGHT });
  }
}

/** Folders the user picked in the system dialog this session. Only these can be changed (git init) or added. */
const pickedFolders = new Set<string>();

/** The windows Orca opened. createWindow keeps each one on Orca's page. */
const orcaWindows = new WeakSet<WebContents>();

function isOrcaUrl(url: string): boolean {
  if (DEV_URL) return url.startsWith(new URL(DEV_URL).origin + "/");
  return url.startsWith(PAGE_URL);
}

/** Only Orca's own page may use the bridge: the top frame of an Orca window, never an iframe or another page. */
function fromOrca(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  return orcaWindows.has(event.sender) && !!frame && frame.parent === null && isOrcaUrl(frame.url);
}

function openInBrowser(url: string) {
  if (/^https?:\/\//.test(url)) void shell.openExternal(url);
}

function guard<A extends unknown[], R>(handler: (event: IpcMainInvokeEvent, ...args: A) => Promise<R> | R) {
  return (event: IpcMainInvokeEvent, ...args: A) => {
    if (!fromOrca(event)) throw new Error("Not allowed.");
    return handler(event, ...args);
  };
}

/** Settles once PATH is the user's own. Anything that runs git, Claude Code or an agent waits for it. */
let pathReady: Promise<void> = Promise.resolve();

function guardWithPath<A extends unknown[], R>(handler: (event: IpcMainInvokeEvent, ...args: A) => Promise<R> | R) {
  return guard(async (event: IpcMainInvokeEvent, ...args: A) => {
    await pathReady;
    return handler(event, ...args);
  });
}

function registerBridge() {
  ipcMain.handle(
    "orca:choose-folder",
    guard(async (event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const options: Electron.OpenDialogOptions = {
        title: "Choose a project folder",
        properties: ["openDirectory", "createDirectory"],
      };
      const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      const folder = result.canceled ? undefined : result.filePaths[0];
      if (!folder) return null;
      pickedFolders.add(folder);
      await pathReady;
      return inspectFolder(folder);
    }),
  );

  // Read-only: reports git details for a folder Orca already knows, e.g. to list its branches.
  ipcMain.handle(
    "orca:inspect-folder",
    guardWithPath(async (_event, folder: unknown) => {
      if (typeof folder !== "string" || !path.isAbsolute(folder) || !(await isDirectory(folder))) return null;
      return inspectFolder(folder);
    }),
  );

  ipcMain.handle(
    "orca:init-git",
    guardWithPath(async (_event, folder: unknown) => {
      if (typeof folder !== "string" || !pickedFolders.has(folder)) throw new Error("Choose the folder first.");
      if (!(await initRepo(folder))) throw new Error("git init failed. Check that git is installed.");
      return inspectFolder(folder);
    }),
  );

  // Projects and their runs, in the local database.
  ipcMain.handle(
    "orca:projects-list",
    guard(() => listProjects()),
  );
  ipcMain.handle(
    "orca:projects-add",
    guardWithPath(async (_event, folder: unknown) => {
      if (typeof folder !== "string" || !pickedFolders.has(folder)) throw new Error("Choose the folder first.");
      return addProject(await inspectFolder(folder));
    }),
  );
  ipcMain.handle(
    "orca:projects-remove",
    guard((_event, id: unknown) => stopRuns(removeProject(id))),
  );
  ipcMain.handle(
    "orca:runs-create",
    guard((_event, projectId: unknown, input: unknown) => createRun(projectId, input)),
  );

  ipcMain.handle(
    "orca:version",
    guard(() => versionInfo()),
  );

  // The page's theme: "light" or "dark" when the user picked one, "system" to follow the OS.
  ipcMain.handle(
    "orca:set-theme",
    guard((_event, theme: unknown) => {
      if (theme !== "light" && theme !== "dark" && theme !== "system") return;
      nativeTheme.themeSource = theme;
      applyChrome();
    }),
  );

  // The Claude Code login on this computer: who is signed in and with which plan. Never a token.
  ipcMain.handle(
    "orca:claude-login",
    guardWithPath(async () => {
      const { signedIn, email, plan, detail, executable, models } = await claudeLogin();
      return {
        signedIn,
        email: email ?? null,
        plan: plan ?? null,
        detail: detail ?? null,
        installed: !!executable,
        models: models ?? [],
      };
    }),
  );

  // Provider keys. The page can set or remove one, but only ever reads back its last four characters and the
  // models that key can call.
  ipcMain.handle(
    "orca:key-status",
    guard((_event, provider: unknown) => keyStatus(provider)),
  );
  ipcMain.handle(
    "orca:key-save",
    guard((_event, key: unknown, provider: unknown) => saveKey(key, provider)),
  );
  ipcMain.handle(
    "orca:key-remove",
    guard((_event, provider: unknown) => removeKey(provider)),
  );
  ipcMain.handle(
    "orca:models",
    guard((_event, provider: unknown) => listModels(provider)),
  );
  ipcMain.handle(
    "orca:model-save",
    guard((_event, provider: unknown, model: unknown) => saveModel(provider, model)),
  );
  ipcMain.handle(
    "orca:model-clear",
    guard(() => clearActiveModel()),
  );

  // Agent runs. Events go to every Orca window; each page keeps only its own run's.
  const broadcast = (event: unknown) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (orcaWindows.has(win.webContents)) win.webContents.send("orca:run-event", event);
    }
  };
  ipcMain.handle(
    "orca:run-attach",
    guard((_event, runId: unknown) => attachRun(runId)),
  );
  ipcMain.handle(
    "orca:run-start",
    guardWithPath((_event, input: unknown) => startRun(input, broadcast)),
  );
  ipcMain.handle(
    "orca:run-command",
    guard((_event, command: unknown) => commandRun(command)),
  );
  // A finished run's branch: its changes, and merging, pushing or discarding it.
  ipcMain.handle(
    "orca:run-changes",
    guardWithPath((_event, input: unknown) => runChanges(input)),
  );
  ipcMain.handle(
    "orca:run-land",
    guardWithPath((_event, input: unknown, action: unknown) => landRun(input, action, broadcast)),
  );
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    title: "Orca",
    backgroundColor: chrome().background,
    titleBarStyle: "hidden",
    // macOS keeps its traffic lights, centered in the page's title bar; elsewhere the window buttons are drawn
    // over it in Orca's colors.
    ...(IS_MAC
      ? { trafficLightPosition: { x: 14, y: (TITLE_BAR_HEIGHT - 12) / 2 } }
      : {
          titleBarOverlay: { color: chrome().bar, symbolColor: chrome().symbols, height: TITLE_BAR_HEIGHT },
          icon: ICON,
        }),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  orcaWindows.add(win.webContents);
  // The bridge trusts whatever page this window shows, so it never leaves Orca's page
  // (e.g. for a file dropped onto it). Web links open in the browser instead. Vite reloads the page in development.
  win.webContents.on("will-navigate", (event, url) => {
    if (isOrcaUrl(url)) return;
    event.preventDefault();
    openInBrowser(url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url);
    return { action: "deny" };
  });

  void win.loadURL(DEV_URL ?? PAGE_URL);
}

registerPageScheme();
if (DEV_URL) loadDevKey();

// One Orca at a time: a second one would take the first one's runs for crashed. Opening it again shows the first.
const isFirst = app.requestSingleInstanceLock();
if (!isFirst) app.exit();
let quitting = false;
let reopen = false;
app.on("second-instance", () => {
  // The window is already gone while runs are stopping, so Orca opens again once it has quit.
  if (quitting) reopen = true;
  const win = BrowserWindow.getAllWindows()[0];
  if (win?.isMinimized()) win.restore();
  win?.focus();
});

// Give running agents a moment to stop and commit their work to their branches before the app exits.
app.on("before-quit", (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  void stopAllRuns().finally(() => {
    if (reopen) app.relaunch();
    // Only once this event is over: with no runs to wait for, quitting right here runs inside the quit that
    // preventDefault cancels, and a window that is slow to close then leaves Orca open without one.
    setImmediate(() => app.quit());
  });
});

app.on("will-quit", closeDb);

/** Opens the database and brings it up to date. Without it nothing works, so a failure says so and quits. */
function openData(): boolean {
  try {
    db();
  } catch (err) {
    const file = path.join(app.getPath("userData"), "orca.sqlite");
    dialog.showErrorBox("Orca couldn't open its data", `${file}\n\n${err instanceof Error ? err.message : err}`);
    app.exit(1);
    return false;
  }
  try {
    importOldRuns();
    closeOpenRuns();
  } catch (err) {
    // Only old runs are affected; the import is tried again next time.
    console.warn("Orca: couldn't tidy up saved runs:", err);
  }
  return true;
}

void app.whenReady().then(async () => {
  // A packaged app gets its icon from the bundle; in development the dock would show Electron's.
  if (IS_MAC && !app.isPackaged) app.dock?.setIcon(ICON);
  nativeTheme.on("updated", applyChrome);
  if (!isFirst || !openData()) return;
  if (app.isPackaged) pathReady = useShellPath();
  servePage(app.isPackaged ? path.join(app.getAppPath(), "web") : path.join(__dirname, "../../web/dist"));
  registerBridge();
  createWindow();
  watchForUpdates();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
