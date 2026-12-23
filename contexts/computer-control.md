# Plan: Agents that control the computer

Orca's agents should be able to use the computer for the user: the web first (open sites, move between tabs, collect
data, fill in forms), then other apps, then anything. Phase 1 is built. The phases, the separate browser profile and the
approval rules below are proposals the user hasn't confirmed yet.

## 1. Decisions

**Browser:** the options, checked against the docs in December 2026.

| Option                         | For                                                                                                                       | Against                                                                                                 | Verdict       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------- |
| Playwright (`playwright-core`) | Page outline made for AI, with element refs (`ariaSnapshot({ mode: "ai" })`, `getByRef`); waiting, tabs, request blocking | One more dependency (14 MB); request blocking doesn't see server redirects                              | **Chosen**    |
| Chrome DevTools Protocol       | No dependency; full access to Chrome                                                                                      | We would rebuild refs, waiting, frames and clicks ourselves                                             | No            |
| Electron web views             | The page shows inside Orca                                                                                                | Ties the engine to Electron, and it must run from the terminal too; we would drive it over CDP as above | Maybe, for UI |

- It drives the **Google Chrome already installed**, so no browser is downloaded, in a window the user can watch.
- **Fresh profile per run**, deleted at the end. Chrome itself no longer allows automating its default profile (since
  version 136).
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
- [ ] One real run on Claude, to see how well the model uses the tools.

### Phase 2: Useful every day

- [ ] A Browser box in the desktop app's composer (`StartInput` in `apps/desktop/src/runs.ts`, then `startRun`).
- [ ] The same tools for the Claude Code runner, which the desktop app uses first. An in-process MCP server
      (`createSdkMcpServer`) wraps `BrowserSession.run`; `decideClaudeTool` sends `mcp__orca_browser__*` to
      `BrowserSession.decide` and keeps denying other MCP tools; calls run one at a time. The code is small, but only a
      real Claude Code session can show that its gate holds, so it isn't wired up yet.
- [ ] Runs with no project: today every run needs a git repo, which makes no sense for "compare these prices".
- [ ] Save extracted data to a file or show it as a table.
- [ ] Hand over to the human mid-run: "sign in here, then press Continue".
- [ ] Approve a kind of action on a site once, so "Load more" isn't asked every time.
- [ ] Downloads and uploads, each with a yes, into a folder of the run's own.
- [ ] Compare with Claude's browser toolset on a few eval tasks.
- [ ] Grok and OpenAI models.

### Phase 3: Signed-in browsing

- [ ] An Orca profile that lasts between runs, where the user signs in by hand to the sites they choose.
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
| Open a menu, tab or folded section                                                               | Allowed |
| Open a site not yet approved in this run                                                         | Asks    |
| Send a form (the card shows what was filled in)                                                  | Asks    |
| Any other button, and links such as "Log out" or "Delete"                                        | Asks    |
| Passwords, card numbers, one-time codes; `file:` and other non-web addresses; downloads; uploads | Denied  |

- The browser enforces the site list itself: a script or pop-up can't take a tab to a site nobody approved, and pages
  can't load things from the user's own network.
- A click runs only if the element is still what the gate judged. Refs from an older read never work.
- What password fields hold is hidden from page text and masked in screenshots. Chrome starts without Orca's API keys.
- Pages are data, never instructions. The prompt says so, but the gate is what holds.

**Known limits:**

- A server redirect to another site is followed once before the page is dropped unread, so that site gets the request.
- Labels come from the page, so a hostile page can disguise a button as a menu. The fresh profile limits the harm.
- An approved site can receive anything the agent types into it or puts in its address, including project code.
- Whether a link is an action is judged by a word list, in English only.
- WebSockets aren't checked against the user's own network.

## 4. Open questions

1. **The user's real Chrome:** attach to it, with its sign-ins? Most useful and most risky. Not touched so far; Phase 3
   offers a separate Orca profile instead.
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
