# Plan: Agents that control the computer

Orca's agents should be able to use the computer for the user: the web first (open sites, move between tabs, collect
data, fill in forms), then other apps, then anything. Phase 1 and signing in (Phase 3) are built. The user confirmed the
lasting Orca profile; the order of the phases and how often to ask are still proposals.

## 1. Decisions

**Browser:** the options, checked against the docs in December 2026.

| Option                         | For                                                                                                                       | Against                                                                                                 | Verdict       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------- |
| Playwright (`playwright-core`) | Page outline made for AI, with element refs (`ariaSnapshot({ mode: "ai" })`, `getByRef`); waiting, tabs, request blocking | One more dependency (14 MB); request blocking doesn't see server redirects                              | **Chosen**    |
| Chrome DevTools Protocol       | No dependency; full access to Chrome                                                                                      | We would rebuild refs, waiting, frames and clicks ourselves                                             | No            |
| Electron web views             | The page shows inside Orca                                                                                                | Ties the engine to Electron, and it must run from the terminal too; we would drive it over CDP as above | Maybe, for UI |

- It drives the **Google Chrome already installed**, so no browser is downloaded, in a window the user can watch.
- **One lasting profile that belongs to Orca** (`src/browserProfile.ts`), so sign-ins survive between runs. It is a
  folder only the user can read, outside every project (`~/Library/Application Support/OrcaBrowserProfile` on a Mac),
  with cookies encrypted by a key in the OS keychain. The user's own Chrome profile is never read, copied or attached
  to; Chrome itself refuses to automate its default profile since version 136.
- **Only the user signs in, by hand, in the visible window.** The agent calls `browser_sign_in`, a card names the site,
  and the run waits. For sites that refuse a sign-in in a controlled browser, `pnpm --filter @orca/engine browser open`
  opens an ordinary Chrome on the same profile.
- **One run at a time has the browser**, since Chrome locks a profile. A second run is told so and can try again.
- `pnpm --filter @orca/engine browser clear` deletes the profile, which signs Orca out everywhere.
- **Our own tools, not Claude's browser toolset, for now.** Claude has an official one (`browser_toolset_20260801`, 27
  tools by default, on every current model). Anthropic scans its results for prompt injection, which ours don't get.
  But it is Claude-only, and it can click by coordinate, which our gate can't judge. Worth comparing in Phase 2:
  `BrowserSession` can sit behind either.

**Desktop:** Claude's computer use tool (`computer_toolset_20260801`): Claude sees screenshots and returns clicks and
keys, and we carry them out. Anthropic advises a separate virtual machine or container. It adds about 4,500 tokens to a
request, plus each screenshot, so the browser tools stay first choice for anything on the web.

## 2. Phases

### Phase 1: Browser tools in our own worker loop

- [x] `BrowserSession` (`packages/engine/src/browser.ts`): open, tabs, read, click, type, scroll, screenshot, extract.
- [x] Rules in `src/browserPolicy.ts`, applied by the same gate node as every other tool.
- [x] `buildWorker({ browser })`, `startRun({ browser: true })` (Builder only), and `--browser` on the CLI.
- [x] Offline tests: real headless Chrome on local pages, with the scripted model.
- [ ] One real run per provider, to see how well each model uses the tools.

### Phase 2: Useful every day

- [ ] A Browser box in the desktop app's composer (`StartInput` in `apps/desktop/src/runs.ts`, then `startRun`).
- [ ] The same tools for the Claude Code runner, which the desktop app uses first. An in-process MCP server
      (`createSdkMcpServer`) wraps `BrowserSession.run`; `decideClaudeTool` sends `mcp__orca_browser__*` to
      `BrowserSession.decide` and keeps denying other MCP tools; calls run one at a time. The code is small, but only a
      real Claude Code session can show that its gate holds, so it isn't wired up yet.
- [ ] Runs with no project: today every run needs a git repo, which makes no sense for "compare these prices".
- [ ] Save extracted data to a file or show it as a table.
- [ ] Approve a kind of action on a site once, so "Load more" isn't asked every time.
- [ ] Downloads and uploads, each with a yes, into a folder of the run's own.
- [ ] Compare with Claude's browser toolset on a few eval tasks.
- [x] Typing into code editors (Monaco, CodeMirror, Ace), as a paste that leaves the clipboard alone.
- [x] A model that stops partway is sent back to work: asked whether everything is done, again after each bit of work.
- [x] A click waits for what the page fetches because of it, so results such as a test run are there to read.
- [x] The same tools, screenshots included, on Claude, Grok and OpenAI models (`fix --browser --model grok-4.3`).

### Phase 3: Signed-in browsing

- [x] An Orca profile that lasts between runs, where the user signs in by hand to the sites they choose.
- [x] Hand over to the human mid-run: the agent asks, the user signs in and approves the card, the run goes on.
- [ ] Clear the profile from the desktop app's Account page, along with a list of signed-in sites.
- [ ] A list of allowed sites per project, and a log of what was done on each.

### Phase 4: Desktop apps

- [ ] Look only: screenshots of one window the user picked.
- [ ] Mouse and keyboard through the computer use tool, in a virtual machine first.
- [ ] Then the user's own Mac: chosen apps only, a visible "Orca is in control" sign and a stop key. Needs macOS Screen
      Recording and Accessibility permission.

### Phase 5: Everything together

- [ ] The Planner picks per step: an API or command first, then the browser, then the desktop.
- [ ] Scheduled and long-running tasks, with approvals sent to the user's phone.

## 3. Safety rules

| Action                                                                                           | Gate    |
| ------------------------------------------------------------------------------------------------ | ------- |
| Read, extract, scroll, screenshot, switch tabs, plain links on an approved site                  | Allowed |
| Fill in a field or tick a box in a form, without sending                                         | Allowed |
| Open a menu, tab or folded section, unless its name is an action such as "Share"                 | Allowed |
| Open a site not yet approved in this run                                                         | Asks    |
| Send a form (the card shows what was filled in)                                                  | Asks    |
| Any other button, and links such as "Log out" or "Delete"                                        | Asks    |
| Anything inside a frame from another site                                                        | Asks    |
| Commands that do more than read, once the run has opened a page                                  | Asks    |
| Signing in                                                                                       | Human   |
| Passwords, card numbers, one-time codes; `file:` and other non-web addresses; downloads; uploads | Denied  |

- The browser enforces the site list itself: a script or pop-up can't take a tab to a site nobody approved, and pages
  can't load things from the user's own network.
- Approval is per run: a signed-in site still needs a yes before an agent opens it again.
- Sending, posting, buying, deleting and account changes ask every time, on approved sites too.
- After the agent fills something in, the page can't send data by itself (autosave, live connections) until the human
  approves an action. The card shows everything filled in.
- A plain link is opened by its address, so the page's own click code doesn't run.
- `BrowserSession.run` checks the rules again and refuses what needs a yes and didn't get one, so a mistake in the
  worker loop can't skip the gate.
- No tool may name the profile folder.
- A click runs only if the element is still what the gate judged. Refs from an older read never work.
- What password and code fields hold, and tokens in addresses, are hidden from page text; the fields are masked in
  screenshots. Chrome starts without Orca's API keys.
- Pages are data, never instructions. The prompt says so, but the gate is what holds.

**Known limits:**

- A server redirect to another site is followed once before the page is dropped unread, so that site gets the request.
- Labels come from the page, so a hostile page can disguise a button as a menu. On a signed-in site that
  matters more, so approve only sites you trust.
- A signed-in mailbox can show one-time codes and private mail in its text, and the agent reads what is on the page.
- An approved site can receive anything the agent types into it or puts in its address, including project code.
- Whether a link is an action is judged by a word list, in English only.
- The hold after a fill covers sending. A page could still put the text in an address it loads.
- A command or script the user approves runs as the user, so it could reach the profile folder. Cookies are encrypted,
  but the keychain, not Orca, guards the key.
- Sign-ins that a site ends when the browser closes don't last.

## 4. Open questions

1. **The user's real Chrome:** answered. Never touched; Orca has its own lasting profile instead.
2. **How often to ask:** every button today. Is approving a site enough for some of them?
3. **Which product is the reference?** The name was heard as "skydive". It may be Sky, the Mac assistant OpenAI bought
   in October 2025: a floating assistant that sees the screen and acts in apps. If so, a quick prompt over any app
   belongs in this plan.
4. **Virtual machine or the user's own Mac** for desktop control?
5. **Terms of sites:** some forbid scraping. Should Orca warn?

## 5. Sources

- [Claude: browser use tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/browser-use-tool) and
  [computer use tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool)
- [Playwright: Page](https://playwright.dev/docs/api/class-page) and
  [BrowserType](https://playwright.dev/docs/api/class-browsertype)
- [Chrome: changes to remote debugging](https://developer.chrome.com/blog/remote-debugging-port)
- [Electron: WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view)
- [OpenAI buys Sky](https://openai.com/index/openai-acquires-software-applications-incorporated/)
