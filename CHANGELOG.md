# Changelog

What changed in each version of the Orca desktop app, newest first. Add a line under "Unreleased" with each change a
user would notice; `pnpm release` moves them under the new version, and they become the release's notes on GitHub.

## Unreleased

- Agents ask for far fewer approvals. Installing a project's listed packages, calling a server on your own computer,
  using the temp folder and running a team plan's checks no longer ask, and neither do tests, builds and simple reads
  in a project with a `.env` file. New packages, the internet and git history still do.
- Agents can never open or change `.env` files, where they used to ask. They can still run a program that uses them:
  the values are hidden before anything reaches the model, and the agent tells you which names are missing.
- Agents' searches skip `.env` files, so secrets no longer show up in search results, and don't follow links that
  lead outside the project.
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
