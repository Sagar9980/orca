import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";

const MARK = "__orca_path__";

/**
 * An app opened from the Dock gets only the system's PATH, so agents couldn't run node, pnpm or anything else from
 * Homebrew or a version manager. This takes the PATH of the user's own login shell, as their terminal has it. When
 * the shell fails or takes too long, the usual install folders are added instead.
 */
export function useShellPath(
  shell = process.env.SHELL || os.userInfo().shell || "/bin/zsh",
  timeout = 20_000,
): Promise<void> {
  if (process.platform === "win32") return Promise.resolve();
  return new Promise((resolve) => {
    // Interactive too: version managers are often set up in .zshrc. The marks skip anything the profile prints. Read
    // with printenv, since fish would print $PATH with spaces.
    const script = `printf ${MARK}; printenv PATH; printf ${MARK}`;
    // An interactive shell ignores the usual SIGTERM.
    const options = { timeout, killSignal: "SIGKILL" } as const;
    const child = execFile(shell, ["-ilc", script], options, (err, stdout) => {
      const found = stdout.split(MARK)[1]?.trim();
      if (found) process.env.PATH = found;
      else {
        console.warn("Orca: couldn't read PATH from the login shell:", err?.message);
        const usual = ["/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local/bin")];
        const now = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
        process.env.PATH = [...now, ...usual.filter((dir) => !now.includes(dir))].join(path.delimiter);
      }
      resolve();
    });
    child.stdin?.end();
  });
}
