import { app } from "electron";
import { autoUpdater } from "electron-updater";
import { readFileSync } from "node:fs";
import path from "node:path";

// New versions come from the repo's GitHub Releases. Only a signed build updates itself: electron-builder.cjs marks it
// with `autoUpdate` in its package.json.

const HOURS = 60 * 60 * 1000;

/** The version downloaded and waiting for Orca to quit. */
let ready: string | null = null;

function updatesItself(): boolean {
  if (!app.isPackaged) return false;
  const about = JSON.parse(readFileSync(path.join(__dirname, "../package.json"), "utf8")) as { autoUpdate?: boolean };
  return about.autoUpdate === true;
}

export const versionInfo = () => ({ version: app.getVersion(), updatesItself: updatesItself(), ready });

/** Downloads new versions in the background. They install when the user quits, so a run is never cut off for one. */
export function watchForUpdates() {
  if (!updatesItself()) return;
  autoUpdater.on("update-downloaded", (update) => (ready = update.version));
  // Offline, a release without a build for this system, or an update the system refused. The next check tries again.
  autoUpdater.on("error", (err) => {
    ready = null;
    console.warn("Orca: couldn't update:", err.message);
  });
  const check = () => void autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, 6 * HOURS);
}
