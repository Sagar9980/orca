import { net, protocol } from "electron";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// The built web app, served to the window at app://orca/. Its addresses are paths like /p/my-app, which a file://
// page can't have: it can't change its path, and reloading one would look for that file.

export const PAGE_URL = "app://orca/";

/** Must run before the app is ready. */
export function registerPageScheme() {
  protocol.registerSchemesAsPrivileged([
    { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

/** The file for an address: a file of the web app, or index.html, which draws the page for any other path. */
export function pageFile(root: string, url: string): string {
  const index = path.join(root, "index.html");
  let file: string;
  try {
    file = path.join(root, decodeURIComponent(new URL(url).pathname));
  } catch {
    return index;
  }
  if (!file.startsWith(root + path.sep)) return index;
  return existsSync(file) && statSync(file).isFile() ? file : index;
}

export function servePage(root: string) {
  protocol.handle("app", (request) => net.fetch(pathToFileURL(pageFile(root, request.url)).toString()));
}
