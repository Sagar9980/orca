import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, vi } from "vitest";

/** A throwaway data folder, with Electron replaced. Import this before anything from src. */
export const data = fs.mkdtempSync(path.join(os.tmpdir(), "orca-desktop-"));

vi.mock("electron", () => ({
  app: { getPath: () => data },
  shell: { openExternal: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  net: {},
  protocol: {},
}));

afterAll(async () => {
  (await import("../src/db")).closeDb();
  fs.rmSync(data, { recursive: true, force: true });
});
