# Changelog

What changed in each version of the Orca desktop app, newest first. Add a line under "Unreleased" with each change a
user would notice; `pnpm release` moves them under the new version, and they become the release's notes on GitHub.

## Unreleased

- Settings open as a compact popup over what you were doing, with a light, dark or system theme choice.
- The run page gives the agents the whole center, with Orca drawn among them and wired to each one. The agent list and
  the messages are smaller; messages open from one line at the bottom.
- A run with one agent shows everything it does and says as a live feed, also when you open the run again later.
- In a team run the board moves to the next agent when one finishes.

## 0.1.1 - 2026-12-28

- A Windows installer, which 0.1.0 was missing.

## 0.1.0 - 2026-12-27

- Orca runs on its own after install: no server, database or account.
- Projects, runs and run history are kept on your computer, and runs from earlier development builds are brought in.
- Runs use your own Claude Code login, or an API key saved in Settings.
- Installers for macOS (Apple silicon and Intel) and Windows.
- Settings shows which version you have.
- Orca quits on the first Command-Q.
- The sidebar folds once you pick a run from it.
