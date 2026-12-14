# Architecture

`claude-cockpit` is an [Electron](https://www.electronjs.org/) app built with
[electron-vite](https://electron-vite.org/) (Vite + React renderer, bundled
main/preload). It embeds real Claude Code sessions and observes them through
Claude Code's own extension points rather than reimplementing anything.

## Why this stack

- **Electron + xterm.js + node-pty** is the proven way to embed *real* terminals
  in a desktop app — it's literally the stack VS Code's integrated terminal uses,
  minus the editor. `node-pty` spawns a genuine OS pseudo-terminal in the main
  process; `xterm.js` is only the on-screen view. So a pane *is* the Claude Code
  TUI, with full color/resize/`Ctrl-C` fidelity.
- We chose [`@homebridge/node-pty-prebuilt-multiarch`](https://www.npmjs.com/package/@homebridge/node-pty-prebuilt-multiarch)
  because it ships prebuilt binaries for both Node and Electron ABIs, avoiding a
  native compile / `electron-rebuild` step. `scripts/pty-smoke.cjs` verifies it
  loads under the current Electron.
- VS Code (extension or fork) was evaluated and rejected: its terminal API can't
  reliably read session state, and webviews can't embed a live, CDP-driven Chrome
  tab — which is exactly the Chrome feature we want.

## Process model

```
src/
├── main/                     Electron main process (Node)
│   ├── index.ts              app lifecycle, window, IPC wiring, hook→status map,
│   │                         dev-session auto-open, browser MCP config, relaunch
│   ├── sessions.ts           SessionManager: ptys + TerminalSession state,
│   │                         persistence/restore (claude --resume), launch flags
│   ├── ingest.ts             localhost HTTP server (:47615) that hooks POST to
│   ├── browser.ts            BrowserManager: per-pane WebContentsView tabs,
│   │                         drive (navigate/click/type/read/screenshot), layout
│   ├── browser-rpc.ts        localhost RPC (:47616) the MCP shim calls
│   ├── sessions-rpc.ts       localhost RPC (:47617) the cross-session MCP shim
│   │                         calls: list siblings / read a session's digest
│   ├── git.ts                git status / push / pull per workspace dir
│   ├── tmux.ts               persistent tmux backing for every session (POSIX)
│   ├── platform.ts           OS choke point: pane shell, arg/path quoting, NPM_BIN
│   ├── transcripts.ts        chokidar watcher → active sub-agent count;
│   │                         sessionDigest() → another session's context summary
│   ├── hooks-install.ts      read/modify ~/.claude/settings.json (managed block)
│   ├── updater.ts            electron-updater wiring (launch-time check; GH Releases)
│   └── store.ts              JSON persistence: names, panes (+ browser tabs),
│                             workspaces, one-time flags
├── preload/
│   └── index.ts              contextBridge → window.cockpit (typed API)
├── renderer/                 React UI
│   └── src/
│       ├── App.tsx           layout, session state, browser panel toggle
│       └── components/
│           ├── Sidebar.tsx       workspaces + sessions, status dots, rename
│           ├── WorkspaceGit.tsx  branch / ↑↓ counts / Pull / Push row
│           ├── TerminalView.tsx  one xterm.js view bound to a pty
│           ├── BrowserPanel.tsx  tab strip + URL bar + bounds for the overlay
│           ├── LaunchDialog.tsx  workspace / custom-session options dialog
│           └── SettingsPanel.tsx hooks, tmux cleanup, close-all, updates
├── shared/
│   └── types.ts              the main↔renderer contract (single source of truth)
├── hooks/
│   └── emit.mjs              the hook handler Claude runs; POSTs events to the app
└── mcp/
    ├── cockpit-browser.mjs   stdio MCP server Claude spawns; forwards browser
    │                         tool calls to the app's RPC, tagged with its pane id
    └── cockpit-sessions.mjs  stdio MCP server: cockpit_list_sessions /
                              cockpit_read_session → cross-session coordination
```

### Data flow

- **Output:** `node-pty` `onData` → `SessionManager` emits `data` → main
  `webContents.send('pty:data', paneId, chunk)` → preload fans out to the
  subscribed `TerminalView` → `term.write()`. Main also keeps a capped per-pane
  buffer so a freshly mounted view can replay missed output via `pty:attach`.
- **Input:** `xterm` `onData` → `cockpit.write` → `ipcRenderer.send('pty:write')`
  → `pty.write()`.
- **State:** any change to a `TerminalSession` (status, name, sub-agent count)
  triggers `SessionManager` to emit `sessions`, broadcast as `sessions:changed`,
  re-rendering the sidebar/status bar.

## Status pipeline

The status signal is intentionally **out-of-band** from the terminal stream.

1. Each pty is spawned with `CLAUDE_COCKPIT_PANE_ID` and
   `CLAUDE_COCKPIT_INGEST_PORT` in its environment.
2. Claude Code hooks (installed in `~/.claude/settings.json`) run `hooks/emit.mjs`,
   which **inherits those env vars**, reads the hook JSON on stdin, tags it with
   the pane id, and POSTs it to `http://127.0.0.1:<port>/`.
3. `handleHookEvent` in `main/index.ts` maps the event to a `SessionStatus` and,
   when the payload carries Claude's `session_id`, binds it to the pane
   (`bindClaudeSession`) so future events that only know Claude's id still map
   home, and so the transcript watcher knows which file to tail.

Why hooks instead of scraping the terminal? VS Code's own terminal-reading API is
unstable, and TUI scraping is brittle. Hooks are a documented, structured signal.

### Status states

`starting · idle · working · waiting · exited` — see `SessionStatus` in
`shared/types.ts`. `waiting` is the one that matters most: it means Claude needs
*you* (a permission grant or a question).

## Transcript watcher / sub-agent count

Once a pane's Claude `session_id` is known, `transcripts.ts` locates
`~/.claude/projects/<project>/<session_id>.jsonl` (waiting for it to appear if
needed) and counts `Task` tool calls without a matching `tool_result` — an
approximation of "sub-agents currently running". The transcript schema we rely on:
each line is a JSON object with `sessionId`, a `message.content[]` array of blocks
(`tool_use` / `tool_result`), and `isSidechain: true` on sub-agent lines.

This is a heuristic and a good place to contribute a more exact implementation
(e.g. pairing `SubagentStart`/`SubagentStop` hooks if/when available).

## Workspaces, persistence & the dev session

- **Workspaces** (`shared/types.ts` `Workspace`) are a directory + default
  `SessionOptions`, stored in the JSON store. New sessions resolve cwd + options
  from their workspace; the LaunchDialog overrides them per session. Paths are
  tilde-expanded at the spawn choke point (`expandTilde` in `sessions.ts`) so a
  hand-typed `~/code/x` can't make `pty.spawn` fail.
- **Persistence/restore:** `SessionManager.persist()` writes every pane (name,
  cwd, command, kind, options, Claude `session_id`, **tmux name**, embedded-browser
  tab URLs) on each change; `restore()` respawns them on boot and reopens their
  browser tabs. On macOS/Linux every claude session is tmux-backed (`tmuxWrap`,
  attach-or-create under a stable `cockpit-<id>` name that doubles as the pane id),
  so restore **re-attaches the live process** — a Cockpit restart / update-app
  relaunch keeps running tasks, scrollback, and `/model` overrides. If the tmux
  session is gone (crash) or tmux is unavailable (Windows), it falls back to
  `claude --resume <id>`. Leak prevention: `close`/`archive`/`closeForWorkspace`
  kill the pane's tmux session, and a boot-time `sweepOrphanTmux()` kills any
  cockpit-owned tmux session no live pane owns. Opt out via the "Keep sessions
  alive" setting (`disableSessionTmux` flag); the dev session always persists.
- **Archive/reopen:** `archive(id)` captures the same record (via the shared
  `toPersisted`, snapshotting tabs *before* the pane teardown) into a separate
  `archived` store list, then kills the pty like `close()` — but the record lives
  on. `archived` is **not** respawned on boot. `restoreArchived(archivedId)` drops
  the record and `create()`s a fresh pane from it (`--resume` + reopened tabs);
  `deleteArchived` forgets it. The renderer sees `ArchivedSessionInfo[]` via
  `listArchivedInfo()` and shows a per-workspace "Archived" list.
- **Restart in place:** `restart(id)` (right-click a session → *Restart session*)
  kills the pty and relaunches `claude` under the **same pane id + position**,
  resuming the conversation with `--resume` (if the transcript still exists) so
  state is retained — handy to pick up a newly-available model. It reuses the
  shared `buildLaunch`/`spawnPty`/`wireProc` helpers, re-binds the sub-agent
  transcript watch, and emits `'reset'` → `pty:reset` so the renderer clears the
  stale xterm before the resumed TUI repaints. The dev (tmux) session is exempt.
- **Sidebar meters:** `SystemMonitor` (`monitor.ts`) samples on an interval and
  emits `SystemStats` → `system:stats` → the sidebar's `SystemStats` component.
  CPU is the delta of idle/total jiffies from `os.cpus()`; memory is
  `os.totalmem/freemem`; the **token meter** is the smoothed delta of
  `SessionManager.totalTokens()` (per-session `tokensTotal`, summed from each
  transcript's per-turn `usage` — input + output + cache-creation, *excluding*
  cache-read). There is no public API for Claude subscription quota, so the token
  reading is a live *throughput* meter, not a percent-of-limit; the ↗ link opens
  the real usage page.
- **Cockpit workspace:** the app's own repo is a built-in workspace
  (`COCKPIT_WORKSPACE_ID`), *synthesized* by `listAllWorkspaces()` rather than
  stored — present by default, not editable/deletable, hidden via the
  `hideCockpitWorkspace` setting. Dev-kind sessions are always grouped into it.
- **Dev session:** `createDevSession()` opens in the app's own repo (baked in at
  build time via `__REPO_ROOT__`) and auto-opens on every launch. With tmux
  installed it runs inside a persistent `cockpit-dev` tmux session, so the real
  `claude` process survives app restarts — Cockpit re-attaches with
  `tmux new-session -A`. **Caveat:** `-A` only applies launch flags when the tmux
  session is *first created*; a long-lived tmux session keeps its original flags
  until killed (Settings → tmux → Kill). On **Windows** (no tmux) the dev session
  is an ordinary ephemeral pane that restores via `claude --resume` like any other
  — no live-process persistence across restarts.
- **Cross-platform:** `platform.ts` is the single place OS differences live. The
  per-pane shell is a login `zsh` running `exec <claude …>` on macOS/Linux vs
  `cmd.exe /c <claude …>` on Windows; arg/path quoting differs (POSIX single-quote
  vs Windows double-quote, the latter avoiding the backslash-doubling that would
  corrupt a `C:\…` path on the command line). Builds: `npm run update-app` is local
  and single-platform; the `release.yml` CI matrix builds macOS + Windows from one
  commit and publishes to GitHub Releases for auto-update. Windows is unsigned.

## Embedded browser (implemented)

Each session can have its own in-app browser that Claude drives — no external
Chrome. Self-containment was the goal; claude-in-chrome can't do this because it
attaches to real Chrome via an account-authenticated extension, which Electron
can't run.

```
claude (pane)  ──spawns──►  mcp/cockpit-browser.mjs   (stdio MCP server)
                              │  newline-delimited JSON-RPC; tags every call
                              │  with CLAUDE_COCKPIT_PANE_ID from inherited env
                              ▼
              Browser RPC server (127.0.0.1:47616, browser-rpc.ts)
                              ▼
              BrowserManager (browser.ts) ── owns WebContentsView tabs per pane
                              ▼
              renderer BrowserPanel reserves a rectangle; main positions the
              active tab's view over it (only the foreground pane's active tab
              is visible)
```

- **Launch wiring:** with `options.chrome` on (default), `claudeFlags()` emits
  `--no-chrome --mcp-config <userData>/cockpit-browser.mcp.json` instead of
  `--chrome`. The config registers `mcp/cockpit-browser.mjs` (shipped as an
  extraResource, like `hooks/`). `--no-chrome` is the key: it disables Claude's
  native Claude-in-Chrome connector (which is on by default globally via
  `claudeInChromeDefaultEnabled`), so a session can't pop open a real external
  Chrome window — it browses only through the embedded WebContentsView. Every
  non-external path (including no-browser sessions like the dev pane) gets
  `--no-chrome`. Opting into `options.externalChrome` (LaunchDialog) restores the
  old `--chrome` behavior for that session.
- **Switching a live session** (sidebar right-click → *Use external Chrome* /
  *Use embedded browser*): the mode is a launch flag, so `setBrowserMode` →
  `SessionManager.restart(id, { chrome, externalChrome })` saves the new options
  and relaunches with `--resume`. `/chrome` inside the session can't override
  `--no-chrome`. The mode (`browserModeOf`) is exported to the pane as
  `CLAUDE_COCKPIT_BROWSER` so `hooks/emit.mjs`'s SessionStart context matches it:
  embedded/off sessions get the embedded-browser note (which tells the agent
  to point the user at this toggle rather than `/chrome`); external sessions are
  told to use Claude in Chrome. `scripts/browser-mode-smoke.cjs` covers flags,
  env and note per mode.
- **Tools exposed to Claude:** `browser_open_tab / navigate / list_tabs /
  close_tab / click / type / press_key / scroll / wait_for / eval / read_text /
  screenshot`.
- **Driving:** `loadURL` + `executeJavaScript` for navigation/reading, and
  **real input over CDP** (`webContents.debugger`, attached lazily per tab):
  `click` locates its target (CSS selector, visible text — deepest exact match
  preferred — or viewport x/y), scrolls it into view, checks it isn't covered
  (`elementFromPoint`), then sends `Input.dispatchMouseEvent` move/press/release;
  `type` focuses (optionally select-all) and sends `Input.insertText`, so
  React-controlled inputs and custom dropdowns (which open on mousedown and
  ignore a scripted `el.click()` / `el.value =`) work — the Apple developer
  portal failed on exactly that. `press_key` → `Input.dispatchKeyEvent`;
  `scroll` → `mouseWheel`. When real input can't apply — the tab isn't on
  screen, the element is covered, or CDP is unavailable (DevTools attached) —
  `click` falls back to dispatching the full pointer/mouse event sequence in the
  page and says so in its result. `wait_for` polls the page for a
  selector/text (or its absence, e.g. a spinner) so agents don't misread a slow
  SPA as "stuck". Screenshots are scaled to CSS px so their coordinates feed
  straight back into `click {x, y}`. `scripts/browser-input-smoke.cjs` covers
  all of it against a React page.
- **Hidden tabs aren't painted:** only the foreground pane's active tab is on
  screen, and Electron neither paints nor resizes a hidden `WebContentsView`
  (a page navigated while hidden gets no rAF and a 0×0 capture; one never shown
  has no viewport at all). `setBackgroundThrottling(false)` at runtime does not
  reliably change this once other views/partitions exist, so we don't rely on
  it. `screenshot` therefore bounds `capturePage()` (which never settles for a
  never-shown view) and errors with a "tab isn't on screen" message instead of
  hanging or returning a blank image.
- **Focus:** a native `WebContentsView` grabs OS keyboard focus on page load /
  element focus, which would interrupt the user typing in a terminal while the
  agent drives the browser in the background. So agent-initiated loads are tagged
  (`tab.agentLoad`, set by the RPC path) and, along with the agent-only
  `click`/`type`, call `focusHost()` when they settle — returning focus to the
  host window and sending `terminal:refocus` so the active `TerminalView` re-grabs
  it. User-initiated loads (URL bar, tab clicks) are *not* tagged, so manual
  browsing keeps focus. `executeJavaScript`/`capturePage` work without OS focus,
  so this never hampers the agent's tools.
- **Layering:** a native `WebContentsView` always paints *over* renderer HTML, so
  an app-level modal (workspace/session dialog, Settings) would be covered. The
  renderer calls `browser.setOverlaySuppressed(true)` whenever a modal is open;
  `BrowserManager.relayout()` then force-hides every view until it's dismissed.
- **Profile:** all tabs share one persistent partition
  (`persist:cockpit-browser`) so logins survive restarts, with the
  `Electron`/app tokens stripped from the user agent so sign-in pages don't
  reject the browser. Chrome's password manager / Sync are **not** available —
  that's proprietary Chrome, not Chromium.
- **Status badge:** independently of all this, `handleHookEvent` flags a session
  as `usingChrome` when a `PreToolUse` event carries a browser MCP tool
  (`isBrowserTool`/`browserToolTarget` in `main/index.ts`) and clears it on
  `Stop` — that's what lights the 🌐 badge, for embedded and external alike.

## Cross-session visibility

Sessions are isolated (separate ptys, worktrees, transcripts), but related bugs
often need coordination, so every normal session gets a second MCP server that
lets it *look at* its siblings — read-only, it never interrupts or messages them.

```
claude (pane)  ──spawns──►  mcp/cockpit-sessions.mjs   (stdio MCP server)
                              │  same shim pattern as cockpit-browser; tags every
                              │  call with CLAUDE_COCKPIT_PANE_ID (to exclude self)
                              ▼
              Sessions RPC server (127.0.0.1:47617, sessions-rpc.ts)
                              ▼
              SessionManager.list()  +  transcripts.sessionDigest()
```

- **Launch wiring:** `claudeFlags()` always appends a second
  `--mcp-config <userData>/cockpit-sessions.mcp.json` for normal sessions
  (Claude merges repeated `--mcp-config` flags), independent of the browser
  choice. The dev session is excluded. The shim reaches the app via
  `CLAUDE_COCKPIT_SESSIONS_PORT` (fixed `:47617`, frozen-env-safe like the browser
  port).
- **Tools exposed to Claude:** `cockpit_list_sessions` (siblings with workspace,
  issue/branch, cwd, live status, sub-agent count) and `cockpit_read_session`
  (resolve a sibling by name / `#issue` / id → a digest of its recent human
  prompts, latest progress, and the files it has been editing).
- **The digest** (`transcripts.sessionDigest`) is a bounded on-disk read of the
  target's `~/.claude/projects/*.jsonl`: real human prompts only (tool_result and
  meta lines filtered out), the last assistant narrative, and de-duped
  `Edit/Write/MultiEdit/NotebookEdit` file paths — so a session can see what a
  related one is touching and avoid stepping on it.

## Issue-driven sessions

GitHub issues become dedicated, concurrent sessions with clean repo sync:

- **Source:** `issues.ts` wraps the `gh` CLI (`issue list/view/close`) in the
  workspace dir — reuses the user's gh auth, fully non-interactive.
- **Isolation:** `worktrees.ts` gives each issue a git worktree + branch
  (`issue/<n>-<slug>`, from `origin/<default>`), stored under
  `userData/worktrees/<repo>/issue-<n>` so the main checkout's `git status`
  stays clean. Concurrent sessions can never touch each other's files.
- **Mapping:** `TerminalSession.issue` (`IssueRef`: number/title/url/branch/
  worktree/repoDir) is set at spawn, shown as a `#<n>` chip, and persisted so
  restarts keep the mapping. The issue body is written *beside* the worktree
  (never committable) and referenced from the kickoff prompt.
- **Kickoff prompt** (`startIssueSession`): issue context → plan-first → then
  *validate the fix* (build/tests, and for a web app open it in the embedded
  browser to visually inspect via the `browser_*` tools) and leave it *open for
  interactive review* (surface the running result, or ask the user how to
  validate when that's unclear) before saying it's ready.
- **Done flow** (`finishIssueWorktree`, serialized through a module-level merge
  queue so only one issue lands at a time): require a clean worktree → fetch →
  `rebase origin/<default>` → `push origin HEAD:refs/heads/<default>` (or local
  `merge --ff-only` when there's no remote) → best-effort `pull --ff-only` in
  the main checkout → `worktree remove` + `branch -D` → `gh issue close
  --comment` with the merged-commit summary → close the pane. On success the
  renderer bumps `issuesRefreshKey`, so each open workspace Issues list re-fetches
  and the just-closed issue drops off.
- **Nothing to merge:** a branch with no commits ahead of the default branch
  (the issue was a duplicate, or needed no code change) returns `status:
  'nothing'` instead of an error, with `issueOpen` from `issueIsOpen()`. The
  renderer asks whether to retire the session anyway; on yes it calls
  `issues.discard` → `discardIssueWorktree` (same merge queue), which re-checks
  that the branch really has no commits — so real work can never be discarded
  this way — then `worktree remove` + `branch -D` and closes the pane. The issue
  itself is left as the session left it (a duplicate is normally already closed
  by hand), and the prompt says so when it's still open.
- **Failure handling:** `dirty` and `conflict` results leave the worktree
  intact and Cockpit *types instructions into that session's pty* (via
  `sendPrompt`, which submits with a **separate delayed Enter** — a `\r` in the
  same write burst is read as pasted text and never submits) so its Claude fixes
  the state; the user presses Done again. The `conflict` instruction hands
  the whole resolution to the session: finish the paused rebase
  (`git rebase --continue`), then — since merging the default branch can change
  behavior — re-validate and **load the app up for interactive testing** (embedded
  browser for a web app, otherwise run it) before the next Done. `doFinish` first
  checks `rebaseInProgress` (via `git rev-parse --git-path rebase-merge`), so a
  second Done while a rebase is still paused returns a clear "finish the rebase"
  message instead of tripping the dirty check or restarting the rebase.

## Git (per workspace)

`git.ts` shells out to `git -C <dir>` with `GIT_TERMINAL_PROMPT=0` (auth failures
return fast instead of hanging): `gitStatus` (branch, upstream, ahead/behind via
`rev-list --left-right --count @{u}...HEAD`, dirty via `status --porcelain`),
`gitPush`, `gitPull`. `WorkspaceGit.tsx` renders the row per workspace — and for
the dev session's repo under "Other" — doing a fast local read on mount plus a
background `git fetch` so the behind/unpulled count is meaningful.

## Extending

- **Add a status source:** handle a new event in `handleHookEvent` and add the
  event name to `EVENTS` in `hooks-install.ts`.
- **Add UI:** the renderer only depends on `shared/types.ts` + `window.cockpit`.
  Add a method to `CockpitApi`, implement it in `preload/index.ts` + an IPC handler
  in `main/index.ts`.
- **Change the terminal:** `TerminalView.tsx` is self-contained; swap themes,
  fonts, or addons there.
