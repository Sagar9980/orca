import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { clearProfile, defaultProfileDir, prepareProfile, profileInUse } from "./browserProfile.js";

// Looks after Orca's own browser profile.
// Usage: pnpm --filter @orca/engine browser open   an ordinary Chrome window on the profile, to sign in ahead of a run
//        pnpm --filter @orca/engine browser clear  delete the profile, signing Orca out everywhere
//        pnpm --filter @orca/engine browser where  print where it is

const dir = defaultProfileDir();
try {
  switch (process.argv.slice(2).filter((arg) => arg !== "--")[0]) {
    case "open":
      open();
      break;
    case "clear":
      await clear();
      break;
    case "where":
      console.log(dir);
      break;
    default:
      console.error("Usage: pnpm --filter @orca/engine browser open | clear | where");
      process.exitCode = 1;
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

/** No automation is attached here, so this also works for sites that refuse a sign-in in a controlled browser. */
function open() {
  if (profileInUse(dir)) throw new Error("Orca's browser is already open.");
  prepareProfile(dir);
  const args = [`--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check"];
  const [command, before] =
    process.platform === "darwin"
      ? ["open", ["-na", "Google Chrome", "--args"]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", "chrome"]]
        : ["google-chrome", []];
  spawn(command as string, [...(before as string[]), ...args], { detached: true, stdio: "ignore" })
    .on("error", (err) => console.error(`Couldn't open Google Chrome: ${err.message}`))
    .unref();
  console.log("Opening Orca's browser. Sign in to the sites you want agents to use, then quit that Chrome window.");
}

async function clear() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const reply = await rl.question(`Delete ${dir}? Orca will be signed out of every site. [y/N] `);
  rl.close();
  if (!/^y(es)?$/i.test(reply.trim())) return;
  console.log(clearProfile(dir) ? "Deleted." : "There was no profile.");
}
