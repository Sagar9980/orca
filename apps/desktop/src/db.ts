import { app } from "electron";
import { drizzle } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// Orca's data on this computer: projects, runs and run history in one SQLite file. Only the main process opens it.
// It uses the SQLite built into Electron's Node, so there is no native module to rebuild per platform.

function open() {
  mkdirSync(app.getPath("userData"), { recursive: true });
  const file = path.join(app.getPath("userData"), "orca.sqlite");
  const client = new DatabaseSync(file);
  // Run history holds the user's code and command output.
  if (process.platform !== "win32") chmodSync(file, 0o600);
  client.exec(
    "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
  );
  const opened = drizzle({ client });
  // Beside dist, both in the repo and in the packaged app.
  migrate(opened, { migrationsFolder: path.join(__dirname, "../drizzle") });
  return opened;
}

let current: ReturnType<typeof open> | undefined;

/** The database, opened and migrated on first use. */
export const db = () => (current ??= open());

/** Folds the write-ahead log back in, so orca.sqlite is complete on its own while the app is closed. */
export function closeDb() {
  current?.$client.close();
  current = undefined;
}
