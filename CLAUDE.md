# CLAUDE.md — working on claude-cockpit

This file orients a Claude Code session that is working on **claude-cockpit itself**
(the "Cockpit Dev" session opens here automatically).

## What this app is

An Electron desktop app that houses multiple Claude Code terminal sessions in one
window: workspaces (folder + default launch options), a side panel with each
session's live status (idle / working / waiting), sub-agent counts, per-workspace
git status + push/pull, and an **embedded per-session browser** Claude drives via
a Cockpit-owned MCP server (🌐 badge lights while browsing; external Chrome is a
per-session opt-in). Sessions can also **see each other** — a second MCP server
lets one session list its siblings and read a digest of another's context to
coordinate related work. Sessions can be **archived** (closed but saved) and
reopened later with their conversation (`--resume`) + browser tabs intact. It
embeds the real `claude` TUI per pane (node-pty +
xterm.js) and observes state out-of-band via Claude Code hooks + transcript
watching — it does **not** reimplement Claude Code.

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design. Key files:

- `src/main/index.ts` — app lifecycle, window, IPC, hook→status mapping, dev
  session auto-open, browser MCP config, relaunch.
- `src/main/sessions.ts` — `SessionManager`: ptys + `TerminalSession` state +
  persistence/restore + launch-flag building (embedded vs external browser).
- `src/main/ingest.ts` — localhost HTTP server (:47615) that Claude hooks POST to.
- `src/main/browser.ts` — `BrowserManager`: per-pane `WebContentsView` tabs,
  drive/observe/screenshot, persistent profile, overlay layout.
- `src/main/browser-rpc.ts` — localhost RPC (:47616) the browser MCP shim calls.
- `src/main/sessions-rpc.ts` — localhost RPC (:47617) the cross-session MCP shim
  calls: list sibling sessions / read another session's transcript digest.
- `src/main/reaper.ts` — kills processes a session left running inside its own
  per-issue worktree, attributed by **cwd** (one `lsof -d cwd` call) since a
  session's children are parented by the tmux server, not our pty. Scoped to
  worktrees on purpose — never a shared workspace folder, where the user's own
  servers live. Used on close/archive, before `worktree remove`, and by the
  boot-time `sweepOrphanWorktrees()` (the analogue of `sweepOrphanTmux`, which
  also deletes husk worktree dirs).
- `src/main/claude-version.ts` — the installed `claude --version` (queried via a
  login shell, cached). Each session is stamped with the build it launched with
  (`TerminalSession.claudeVersion`), because a live tmux-backed session keeps
  running its original binary — that's what `SessionManager.restartMany()` and
  Settings' "Update outdated to latest Claude" compare against. Claude Code
  auto-updates on disk in the background (its TUI then shows "Update installed ·
  Restart to update"), so main re-polls every 5 min (`pollClaudeVersion`) and
  pushes changes to the renderer; the sidebar flags outdated sessions (⬆ chip,
  `isClaudeOutdated` in `shared/types.ts`) with a header "⬆ Update N" button
  that relaunches only the *idle* ones, Cockpit Dev included, after a confirm
  listing what restarts and what's skipped as busy (right-click → "Restart to
  update Claude" does one session, confirming first if it's busy).
- `src/main/gateway.ts` — LAN phone/tablet gateway (`:47618`, bound to all
  interfaces, token-gated): serves the mobile client and streams live session +
  system-stat updates over Server-Sent Events. Read-only for now (see
  `docs/mobile/PLAN.md`). `src/main/mobile-client.ts` is the self-contained mobile
  web app it serves (embedded as a string — no build step).
- `src/main/git.ts` — git status / push / pull for workspace dirs (exports `runGit`).
- `src/main/issues.ts` — gh CLI wrapper: list/view/close issues, list repo labels,
  create an issue (`--body-file`), and upload a pasted image to GitHub's
  user-attachments store (undocumented `uploads.github.com` endpoint, Bearer token)
  so it can be embedded in an issue body.
- `src/main/worktrees.ts` — per-issue worktree/branch isolation + the serialized
  Done flow (rebase → merge to default branch → push → cleanup).
- `src/main/tmux.ts` — persistent tmux backing for **every** claude session
  (macOS/Linux only; `tmuxBin()` short-circuits to null on Windows). Each pane's
  tmux name IS its pane id (stable across restarts, so the frozen hook env still
  matches); `tmuxWrap()` is the generic attach-or-create. Sessions are killed on
  close/archive/workspace-remove and a boot-time `sweepOrphanTmux()` clears any
  left by a crash — so tmux never leaks past a pane. Opt out via the
  `disableSessionTmux` flag (dev always persists).
- `src/main/platform.ts` — the cross-platform choke point: `buildShellInvocation()`
  (login-zsh `exec` on POSIX vs `cmd.exe /c` on Windows), `quoteArg`/`quotePath`
  (POSIX single-quote vs Windows double-quote, no backslash-doubling), `NPM_BIN`,
  `IS_MAC`/`IS_WINDOWS`. Touch this — not ad-hoc `process.platform` checks — when
  adding OS-specific behavior.
- `src/main/transcripts.ts` — sub-agent counting + per-session token totals from
  `~/.claude/projects/*.jsonl`. The watcher scans **incrementally**: it keeps a
  byte offset + running state (`scanTranscript`/`newScanState`) and parses only
  appended lines, debounced ~250 ms. Transcripts reach 40 MB+, so the old
  full re-parse on every append cost ~118 ms of blocked main thread and ~92 MB
  of allocation per event, per session. When touching it, keep the stats
  foldable and never consume a partial trailing line (a change event can land
  mid-write); `sessionDigest` still reads whole files, but only on demand.
- `src/main/monitor.ts` — `SystemMonitor`: samples system CPU/memory + Claude token
  throughput and pushes `SystemStats` to the renderer for the sidebar meters.
- `src/main/store.ts` — JSON persistence (names, panes + browser tabs, workspaces,
  flags, and a durable `uiState` bag — collapsed workspaces, active session,
  per-workspace issue panel filter/expanded — via the `ui.get`/`ui.set` bridge; use
  this, not renderer `localStorage`, for state that must survive restarts, since
  `localStorage` is origin-scoped across dev vs packaged builds).
- `src/preload/index.ts` — the `window.cockpit` bridge.
- `src/renderer/src/` — React UI (`App.tsx`, `components/Sidebar.tsx`,
  `TerminalView.tsx`, `BrowserPanel.tsx`, `WorkspaceGit.tsx`, `LaunchDialog.tsx`,
  `SettingsPanel.tsx`).
- `src/shared/types.ts` — the main↔renderer contract; **change this first** when
  adding a feature.
- `hooks/emit.mjs` — the hook handler Claude runs; POSTs events to the app.
- `mcp/cockpit-browser.mjs` — stdio MCP server Claude spawns; forwards browser
  tool calls to the app, tagged with the pane id (keep dependency-free, like
  `emit.mjs`).
- `mcp/cockpit-sessions.mjs` — stdio MCP server for cross-session coordination
  (`cockpit_list_sessions` / `cockpit_read_session`); forwards to `sessions-rpc.ts`
  tagged with the pane id (keep dependency-free, like `emit.mjs`).

## Reclaiming resources (sleep / discard)

Many sessions open but few in use was costing ~2 GB: each idle session held a
50–530 MB `claude` process, and each embedded browser tab a full Chromium
renderer (only one is ever visible). Two mechanisms, both reversible:

- **Tab discarding** (`BrowserManager.discardTab`/`sweepIdleTabs`) tears down a
  tab's `WebContentsView` but keeps the tab + URL; `ensureView()` revives it on
  any access (user *or* agent), so it's invisible apart from a reload.
- **Session sleep** (`SessionManager.sleep`/`wake`) stops an idle session's
  `claude` + tmux and discards its tabs, keeping `claudeSessionId` so `wake()`
  relaunches with `--resume`. Never sleeps the dev session or anything
  mid-task; sessions in a collapsed workspace sleep sooner. Toggle:
  Settings → *Sleep idle sessions*.

When killing a pty deliberately, note `wireProc` ignores a superseded pty's
late `onExit` — otherwise it would overwrite `asleep` with `exited`.

## Conventions

- TypeScript strict. Keep `src/shared/types.ts` the single source of truth.
- Status detection stays **out-of-band** — never scrape terminal output to infer
  state; use hooks / transcripts.
- Keep `hooks/emit.mjs` dependency-free and fast (it runs on every hook).
- Match surrounding code style.

## Build / verify before committing

```bash
npm run typecheck     # tsc on main+preload and renderer
npm run build         # bundles into out/
npx electron scripts/pty-smoke.cjs   # native pty loads → PTY_OUTPUT:"pty-ok"
npx electron scripts/webview-cdp-smoke.cjs   # embedded-browser control → SMOKE_RESULT: PASS
node scripts/gateway-smoke.mjs               # LAN phone gateway serves + token-gates → SMOKE_RESULT: PASS
node scripts/reaper-smoke.mjs                # worktree process reaper (by cwd) → SMOKE_RESULT: PASS
node scripts/transcript-smoke.mjs            # incremental transcript scan == full parse → SMOKE_RESULT: PASS
npx electron scripts/tab-discard-smoke.cjs   # browser tab discard + revive → SMOKE_RESULT: PASS
npx electron scripts/browser-screenshot-smoke.cjs  # off-screen tab screenshot errors fast, no hang → SMOKE_RESULT: PASS
npx electron scripts/browser-input-smoke.cjs # agent click/type/keys/scroll/wait_for on a React page → SMOKE_RESULT: PASS
npx electron scripts/browser-mode-smoke.cjs  # embedded/external/off launch flags + hook note → SMOKE_RESULT: PASS
npx electron scripts/sleep-wake-smoke.cjs    # session sleep/wake guards → SMOKE_RESULT: PASS
```

Note `webview-cdp-smoke.cjs` is currently failing on a clean tree (pre-existing
bit-rot, unrelated to the app code — it only imports Electron).

## How "rebuild & relaunch" works

The app persists every open pane (name, cwd, command, Claude `session_id`, tmux
name) to its userData store on each change; on boot `SessionManager.restore()`
respawns panes. On macOS/Linux each pane is tmux-backed, so restore **re-attaches
the still-running claude process** (live state intact); if the tmux session is
gone (or on Windows) it falls back to `claude --resume <id>` to bring back the
conversation in a fresh process.

## Updating the installed app (local, no GitHub)

`npm run update-app` (→ `scripts/update-app.mjs`, which dispatches to
`install-local.sh` on macOS / `install-local.ps1` on Windows) is the local update
mechanism for the packaged Desktop app: it rebuilds and swaps the installed app in
place. On macOS it then **POSTs `/update-staged` to the running app's ingest
server (:47615)** rather than force-quitting — the app shows a "restart now / later"
prompt and keeps a **⟳ Restart to update** button in the sidebar until you choose;
restarting spawns a detached watcher that reopens the fresh build after quit
(`applyStagedUpdate` in `src/main/index.ts`). The prompt (also opened by the sidebar button)
lists any mid-task sessions and whether each survives the restart — tmux-backed
ones keep running unless *kill tmux on quit* is on. If the app isn't reachable (not
running, or an older build without the endpoint) the script falls back to the old
detached-watcher + `osascript quit` auto-relaunch. No notarization/signing prompts
— a locally-built app isn't quarantined. You can run this from the **Cockpit Dev**
session: the dev session's cwd is the real repo even in the packaged app, because
the repo path is baked in at build time via `__REPO_ROOT__`
(`electron.vite.config.ts` `define` → `REPO_ROOT` in `src/main/index.ts`).

Note: `update-app` only builds the platform it runs on. To ship a feature to BOTH
platform releases, push a version tag (`v*`) — `.github/workflows/release.yml`
builds macOS + Windows from the same commit and publishes both to a GitHub Release,
and the app auto-updates from that feed (launch-time check in
`src/main/updater.ts`). The in-app `relaunchApp()` only relaunches the current
bundle — it can't update a packaged app (the `out/` bundle lives in a read-only
asar).

## Cross-platform (macOS + Windows)

- All OS differences route through `src/main/platform.ts` — don't sprinkle
  `process.platform` checks. The pane shell, arg/path quoting, and `npm` binary
  all come from there.
- Windows has no tmux: `tmuxBin()` returns null, so all sessions use the ephemeral
  pane + `claude --resume` fallback (no live-process persistence across restarts —
  acceptable, conversations still restore). tmux persistence is a macOS/Linux-only
  enhancement; there's no clean Windows equivalent.
- The out-of-band plumbing is already portable: hooks run as `node "<path>"`
  (`hooks-install.ts`, via `quotePath` so Windows `C:\…` paths aren't backslash-
  doubled) and MCP shims via `{ command: 'node', args: [...] }`. Both require
  `node` on `PATH` in the Claude session's environment.
- Windows builds are **unsigned** for now (SmartScreen warns on first download).

## Git / GitHub

Public repo: `failurite/claude-cockpit` (origin, branch `main`). Each feature or
bug fix gets its own commit with a clear description of what changed, **pushed to
origin immediately** — don't accumulate unpushed commits. Keep the docs current in
the same change. Run typecheck + build before committing. (Never commit the
personal `scripts/*-claude-local.sh` migration scripts.)

## Roadmap (see README)

The embedded per-session browser **superseded** the old "CDP tab mirror" roadmap
item — sessions drive in-app `WebContentsView` tabs via the `cockpit-browser` MCP
server, with real CDP input (click/type/press_key/scroll) plus wait_for/eval.
Remaining: split/grid layout, background-tab screenshots (Electron doesn't paint a
hidden view), Linux. Windows is now experimentally supported (see the cross-platform section).
