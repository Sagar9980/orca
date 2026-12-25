import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Where Orca's own browser profile lives: one folder per user, outside every project, holding the sign-ins the user
// made by hand in Orca's Chrome window. The user's own Chrome profile is never read. A marker file says a folder is
// Orca's, so a wrong path can't make Orca open or delete someone else's.

/** Also how policy.ts recognizes the folder in a tool call. */
export const PROFILE_FOLDER = "OrcaBrowserProfile";
const MARKER = "orca-profile";

export function defaultProfileDir(): string {
  const home = os.homedir();
  const base =
    process.platform === "darwin"
      ? path.join(home, "Library/Application Support")
      : process.platform === "win32"
        ? (process.env.LOCALAPPDATA ?? path.join(home, "AppData/Local"))
        : (process.env.XDG_DATA_HOME ?? path.join(home, ".local/share"));
  return path.join(base, PROFILE_FOLDER);
}

/** Creates the profile folder if needed and makes it readable by the user only. Throws when it isn't Orca's. */
export function prepareProfile(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkOurs(dir);
  fs.chmodSync(dir, 0o700);
  mark(dir);
}

function mark(dir: string) {
  fs.writeFileSync(
    path.join(dir, MARKER),
    "Orca's browser profile. `pnpm --filter @orca/engine browser clear` deletes it.\n",
  );
}

/** Deletes the profile, which signs Orca out everywhere. False when there was none. */
export function clearProfile(dir: string): boolean {
  if (!fs.existsSync(dir)) return false;
  checkOurs(dir);
  if (profileInUse(dir))
    throw new Error("Orca's browser is open. Close it or wait for the run to end, then try again.");
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    // What is left is still Orca's, so it can be cleared again.
    if (fs.existsSync(dir)) mark(dir);
    throw err;
  }
  return true;
}

function checkOurs(dir: string) {
  // A link could point at another profile, such as the user's own.
  const isFolder = fs.lstatSync(dir).isDirectory();
  const files = isFolder ? fs.readdirSync(dir) : [];
  if (!isFolder || (files.length > 0 && !files.includes(MARKER)))
    throw new Error(`${dir} isn't a browser profile made by Orca, so it was left alone.`);
}

/** Whether a Chrome has the profile open. Chrome keeps a link named SingletonLock to "<computer>-<process id>". */
export function profileInUse(dir: string): boolean {
  let pid: number;
  try {
    pid = Number(/-(\d+)$/.exec(fs.readlinkSync(path.join(dir, "SingletonLock")))?.[1]);
  } catch {
    return false; // No lock. On Windows there never is one; deleting files that are open fails there.
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // The lock of a Chrome that crashed names a process that is gone.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
