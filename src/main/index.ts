import { app, BrowserWindow, ipcMain, dialog, nativeImage, shell } from 'electron'
import { join, dirname, basename } from 'path'
import { fileURLToPath } from 'url'
import { existsSync, mkdirSync, renameSync } from 'fs'
import { homedir } from 'os'
import { randomUUID } from 'crypto'
import { spawn } from 'child_process'
import { writeFileSync } from 'fs'
import { SessionManager, expandTilde } from './sessions.js'
import { SystemMonitor } from './monitor.js'
import { startIngestServer, type IngestServer } from './ingest.js'
import { BrowserManager } from './browser.js'
import { startBrowserRpc, type BrowserRpcServer } from './browser-rpc.js'
import { startSessionsRpc, type SessionsRpcServer } from './sessions-rpc.js'
import { startGateway, type Gateway } from './gateway.js'
import { claudeVersion, onClaudeVersionChange, pollClaudeVersion } from './claude-version.js'
import { gitStatus, gitPush, gitPull, gitClone } from './git.js'
import {
  ghAvailable,
  listIssues,
  viewIssue,
  closeIssue,
  issueIsOpen,
  createRepo,
  renameRepo,
  listLabels,
  createIssue,
  uploadIssueImage
} from './issues.js'
import {
  createIssueWorktree,
  finishIssueWorktree,
  discardIssueWorktree,
  sweepOrphanWorktrees,
  TASK_FILE
} from './worktrees.js'
import type { IssueDoneResult, IssueRef } from '../shared/types.js'
import {
  initStore,
  getFlag,
  setFlag,
  getWorkspaces,
  saveWorkspaces,
  getCollapsedWorkspaces,
  saveCollapsedWorkspaces,
  getUiState,
  setUiValue,
  getGatewayToken,
  setGatewayToken,
  getArchivedSessions
} from './store.js'
import { hookStatus, installHooks, uninstallHooks } from './hooks-install.js'
import { initUpdater } from './updater.js'
import {
  isTmuxAvailable,
  listCockpitSessions,
  killCockpitSession,
  killAllCockpitSessions
} from './tmux.js'
import { IS_MAC, NPM_BIN, ensureUserPath } from './platform.js'
import type { HookEvent, Workspace, AppSettings, SessionOptions, BrowserMode } from '../shared/types.js'
import { COCKPIT_WORKSPACE_ID } from '../shared/types.js'

/** Fixed ingest port so a persistent tmux dev session can reach us after restarts. */
const INGEST_PORT = 47615
/** Fixed browser-RPC port so a session's frozen MCP env keeps reaching us after restarts. */
const BROWSER_RPC_PORT = 47616
/** Fixed sessions-RPC port (cross-session visibility); same frozen-env rationale. */
const SESSIONS_RPC_PORT = 47617
/** Fixed LAN gateway port for the phone client (bound to all interfaces). */
const GATEWAY_PORT = 47618
/** Discard an embedded browser tab's renderer after this long out of view. */
const TAB_IDLE_DISCARD_MS = 10 * 60_000
/** Sleep an idle, unselected session after this long without activity. */
const IDLE_SLEEP_MS = 30 * 60_000
/** …and sooner when its workspace is collapsed (an explicit "not using this"). */
const COLLAPSED_SLEEP_MS = 5 * 60_000

const __dirname = dirname(fileURLToPath(import.meta.url))
/** Project root (out/main/index.js -> ../..). In dev this is the repo; packaged it's the bundle. */
const APP_ROOT = join(__dirname, '..', '..')
const ICON_PNG = join(APP_ROOT, 'build', 'icon.png')

/**
 * The source checkout to edit/build from. Baked in at build time (`__REPO_ROOT__`)
 * so the packaged Desktop app still opens its dev session in the real repo — and
 * `npm run update-app` can rebuild from there. Falls back to APP_ROOT if the baked
 * path no longer exists (e.g. the repo was moved/deleted after building).
 */
const REPO_ROOT = existsSync(join(__REPO_ROOT__, 'package.json')) ? __REPO_ROOT__ : APP_ROOT

let mainWindow: BrowserWindow | null = null
let manager: SessionManager
let ingest: IngestServer
let browserMgr: BrowserManager
let browserRpc: BrowserRpcServer
let sessionsRpc: SessionsRpcServer
let monitor: SystemMonitor | null = null
let gateway: Gateway | null = null
/** Path to a locally-built app swapped in by `update-app`, awaiting a restart to apply. */
let stagedUpdatePath: string | null = null
/** Set true only on the launch where we auto-installed hooks (for the one-time notice). */
let hooksJustInstalled = false

/** Absolute path to the hook emitter script (dev: repo/hooks, prod: resources). */
function emitScriptPath(): string {
  // Packaged: hooks/ is shipped as an extraResource next to the asar, so Claude
  // (an external process) can run emit.mjs — it can't execute from inside app.asar.
  if (app.isPackaged) return join(process.resourcesPath, 'hooks', 'emit.mjs')
  // Dev: out/main/index.js -> ../../hooks/emit.mjs in the repo.
  return join(__dirname, '..', '..', 'hooks', 'emit.mjs')
}

/** Absolute path to the embedded-browser MCP shim (dev: repo/mcp, prod: resources). */
function browserMcpScriptPath(): string {
  if (app.isPackaged) return join(process.resourcesPath, 'mcp', 'cockpit-browser.mjs')
  return join(__dirname, '..', '..', 'mcp', 'cockpit-browser.mjs')
}

/**
 * Write (once per launch) the `--mcp-config` file that registers the
 * cockpit-browser MCP server for normal sessions, and return its path. The shim
 * learns its pane id + RPC port from inherited pty env, so this config is shared.
 */
function writeBrowserMcpConfig(): string {
  const cfg = {
    mcpServers: {
      'cockpit-browser': { command: 'node', args: [browserMcpScriptPath()] }
    }
  }
  const path = join(app.getPath('userData'), 'cockpit-browser.mcp.json')
  writeFileSync(path, JSON.stringify(cfg, null, 2))
  return path
}

/** Absolute path to the cross-session MCP shim (dev: repo/mcp, prod: resources). */
function sessionsMcpScriptPath(): string {
  if (app.isPackaged) return join(process.resourcesPath, 'mcp', 'cockpit-sessions.mjs')
  return join(__dirname, '..', '..', 'mcp', 'cockpit-sessions.mjs')
}

/**
 * Write (once per launch) the `--mcp-config` file registering the cockpit-sessions
 * MCP server, handed to every normal session so it can see/read its siblings. The
 * shim learns its pane id + RPC port from inherited pty env, so this config is shared.
 */
function writeSessionsMcpConfig(): string {
  const cfg = {
    mcpServers: {
      'cockpit-sessions': { command: 'node', args: [sessionsMcpScriptPath()] }
    }
  }
  const path = join(app.getPath('userData'), 'cockpit-sessions.mcp.json')
  writeFileSync(path, JSON.stringify(cfg, null, 2))
  return path
}

/** True for MCP tools that drive a browser (claude-in-chrome and friends). */
function isBrowserTool(toolName: string): boolean {
  return /^mcp__/.test(toolName) && /(chrome|browser|playwright|puppeteer)/i.test(toolName)
}

/** A short label for a browser tool call, e.g. "navigate example.com", or null if not a browser tool. */
function browserToolTarget(e: HookEvent): string | null {
  const toolName = String(e.tool_name || '')
  if (!isBrowserTool(toolName)) return null
  const action = toolName.split('__').slice(2).join('__') || 'browser'
  const input = e.tool_input as { url?: string; href?: string } | undefined
  const url = input?.url || input?.href
  if (typeof url === 'string') {
    try {
      return `${action} ${new URL(url).host}`
    } catch {
      /* not a URL */
    }
  }
  return action
}

/** Map an incoming hook event to a status change on the right pane. */
function handleHookEvent(e: HookEvent): void {
  let paneId = e.cockpit_pane_id
  if (!paneId && e.session_id) paneId = manager.paneIdForClaudeSession(e.session_id)
  if (!paneId) return

  if (e.session_id) manager.bindClaudeSession(paneId, e.session_id)

  const name = e.hook_event_name
  const tool = (e.tool_name as string) || 'a tool'
  const browser = browserToolTarget(e)
  switch (name) {
    case 'SessionStart':
      return manager.setStatus(paneId, 'idle', 'session started')
    case 'UserPromptSubmit':
      return manager.setStatus(paneId, 'working', 'you sent a prompt')
    case 'PreToolUse':
      if (browser) manager.setUsingChrome(paneId, true, browser)
      return manager.setStatus(paneId, 'working', browser ? `🌐 ${browser}` : `running ${tool}`)
    case 'PostToolUse':
      return manager.setStatus(paneId, 'working', browser ? `🌐 ${browser}` : `ran ${tool}`)
    case 'SubagentStop':
      return manager.setStatus(paneId, 'working', 'a sub-agent finished')
    case 'Stop':
      manager.setUsingChrome(paneId, false)
      return manager.setStatus(paneId, 'idle', 'finished — ready')
    case 'SessionEnd':
      manager.setUsingChrome(paneId, false)
      return manager.setStatus(paneId, 'idle', 'session ended')
    case 'Notification': {
      const kind = String(e.notification_type || e.matcher || '').toLowerCase()
      if (kind.includes('permission')) return manager.setStatus(paneId, 'waiting', 'awaiting permission')
      if (kind.includes('elicit')) return manager.setStatus(paneId, 'waiting', 'needs your input')
      if (kind.includes('idle')) return manager.setStatus(paneId, 'idle', 'waiting for your input')
      return manager.setStatus(paneId, 'waiting', kind || 'needs attention')
    }
    default:
      return
  }
}

function broadcastSessions(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('sessions:changed', manager.list())
  }
}

async function bootstrap(): Promise<void> {
  initStore()

  // Auto-install status hooks once, ever. If the user later removes them, we
  // won't reinstall (the flag stays set), so we never fight their choice.
  if (!getFlag('hooksAutoInstallTried')) {
    setFlag('hooksAutoInstallTried', true)
    try {
      if (!hookStatus(emitScriptPath()).installed) {
        installHooks(emitScriptPath())
        hooksJustInstalled = true
      }
    } catch {
      /* settings.json unwritable — fall back to the manual banner */
    }
  }

  ingest = await startIngestServer(handleHookEvent, INGEST_PORT, (info) => {
    // `npm run update-app` swapped a fresh build in on disk and pinged us instead
    // of force-quitting. Remember where it is and let the user choose when to
    // restart into it (prompt + persistent button in the renderer).
    stagedUpdatePath = info.appPath || null
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:staged')
  })

  // Embedded per-session browser: RPC endpoint the MCP shim calls, the manager
  // that owns the WebContentsViews, and the shared --mcp-config we hand sessions.
  browserMgr = new BrowserManager()
  browserRpc = await startBrowserRpc(browserMgr, BROWSER_RPC_PORT)
  const browserMcpConfig = writeBrowserMcpConfig()

  // Cross-session visibility: an RPC the cockpit-sessions shim calls to list/read
  // siblings. Started before the manager exists, so it reads the list lazily.
  sessionsRpc = await startSessionsRpc(() => manager?.list() ?? [], SESSIONS_RPC_PORT)
  const sessionsMcpConfig = writeSessionsMcpConfig()

  manager = new SessionManager(
    ingest.port,
    {
      mcpConfig: browserMcpConfig,
      port: browserRpc.port,
      getTabs: (paneId) => browserMgr.listTabs(paneId).map((t) => ({ url: t.url, active: t.active })),
      restoreTabs: (paneId, tabs) => void browserMgr.restoreTabs(paneId, tabs)
    },
    { mcpConfig: sessionsMcpConfig, port: sessionsRpc.port }
  )

  manager.on('data', (paneId: string, chunk: string) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('pty:data', paneId, chunk)
    }
  })
  manager.on('sessions', broadcastSessions)
  // A restarted pane keeps its id but its terminal content is stale — tell the
  // renderer to clear that xterm view before the relaunched claude repaints.
  manager.on('reset', (paneId: string) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('pty:reset', paneId)
    }
  })
  manager.on('closed', (paneId: string) => browserMgr.disposePane(paneId))
  // A sleeping session drops its tabs' renderers too (they revive on access).
  manager.on('sleep', (paneId: string) => browserMgr.discardPane(paneId))

  // Sidebar meters: sample system CPU/memory + Claude token throughput and push
  // to the renderer on an interval.
  monitor = new SystemMonitor(() => manager.totalTokens())
  monitor.on('stats', (stats) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('system:stats', stats)
    }
  })
  monitor.start()

  // Notice Claude Code's background auto-update (each pane's TUI then says
  // "Update installed · Restart to update") so the sidebar can offer to relaunch
  // the sessions still running the old build.
  pollClaudeVersion(5 * 60_000)
  onClaudeVersionChange((v) => {
    console.log(`[cockpit] installed claude changed → ${v}`)
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('claude:version-changed', v)
  })

  // Reclaim memory from embedded browser tabs nobody is looking at. Only one tab
  // is ever visible, but every other one keeps a full Chromium renderer running
  // page JS/timers/sockets — that was ~1.95 GB across 15 tabs. Discarded tabs
  // reload transparently on access.
  setInterval(() => {
    const n = browserMgr.sweepIdleTabs(TAB_IDLE_DISCARD_MS)
    if (n) console.log(`[cockpit] discarded ${n} idle browser tab(s)`)
    sweepSleepableSessions()
  }, 60_000)

  // LAN gateway for the phone/tablet client (read-only dashboard for now). Bound
  // to all interfaces but gated by a persistent random token.
  let gwToken = getGatewayToken()
  if (!gwToken) {
    gwToken = randomUUID()
    setGatewayToken(gwToken)
  }
  try {
    gateway = await startGateway({ manager, monitor, token: gwToken, preferredPort: GATEWAY_PORT })
    console.log(`[cockpit] phone gateway on ${gateway.url}`)
  } catch (e) {
    console.error('[cockpit] phone gateway failed to start:', e)
  }

  browserMgr.on('tabs', (paneId: string, tabs: unknown) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('browser:tabs', paneId, tabs)
    }
    // Tab opened/closed/navigated → re-persist so a restart restores them.
    manager?.persistNow()
  })

  // ---- IPC ----
  ipcMain.handle('sessions:list', () => manager.list())
  ipcMain.handle('sessions:create', (_e, opts) => createSession(opts))
  ipcMain.handle('sessions:close', (_e, id: string) => manager.close(id))
  ipcMain.handle('sessions:restart', (_e, id: string) => manager.restart(id))
  ipcMain.handle('sessions:set-browser-mode', (_e, id: string, mode: BrowserMode) =>
    manager.restart(id, { chrome: mode !== 'off', externalChrome: mode === 'external' })
  )
  ipcMain.handle('sessions:close-all', () => {
    manager.closeAll()
    killAllCockpitSessions() // sweep any tmux the dev session left behind
    return listCockpitSessions()
  })
  // Bulk relaunch so every session picks up a newly-installed `claude` (a live
  // session keeps running the build it launched with). Re-query the version first
  // so "outdated" is judged against what's actually on disk right now.
  ipcMain.handle('sessions:restart-all', async () => {
    const version = await claudeVersion(true)
    return { ...manager.restartMany({ onlyOutdated: false, version }), version }
  })
  ipcMain.handle('sessions:restart-outdated', async (_e, includeDev?: boolean) => {
    const version = await claudeVersion(true)
    return { ...manager.restartMany({ onlyOutdated: true, version, includeDev: !!includeDev }), version }
  })
  // Put every session on one model (an alias like `opus[1m]` tracks the newest in
  // that family; 'default' means no --model at all).
  ipcMain.handle('sessions:apply-model-all', async (_e, model: string) => {
    const version = await claudeVersion(true)
    return { ...manager.restartMany({ onlyOutdated: false, version, model }), version }
  })
  ipcMain.handle('claude:version', () => claudeVersion(true))
  ipcMain.handle('sessions:wake', (_e, id: string) => manager.wake(id))
  ipcMain.handle('sessions:sleep', (_e, id: string) => manager.sleep(id))
  ipcMain.handle('sessions:rename', (_e, id: string, name: string) => manager.rename(id, name))
  ipcMain.on('sessions:set-model', (_e, id: string, arg: string) => manager.setModel(id, arg))
  ipcMain.handle('sessions:archive', (_e, id: string) => {
    manager.archive(id)
    return manager.listArchivedInfo()
  })
  ipcMain.handle('sessions:archived-list', () => manager.listArchivedInfo())
  ipcMain.handle('sessions:restore-archived', (_e, archivedId: string) =>
    manager.restoreArchived(archivedId)
  )
  ipcMain.handle('sessions:delete-archived', (_e, archivedId: string) => {
    manager.deleteArchived(archivedId)
    return manager.listArchivedInfo()
  })
  ipcMain.handle('pty:attach', (_e, id: string) => manager.getBuffer(id))
  ipcMain.on('pty:write', (_e, id: string, data: string) => manager.write(id, data))
  ipcMain.on('pty:resize', (_e, id: string, cols: number, rows: number) =>
    manager.resize(id, cols, rows)
  )
  ipcMain.handle('hooks:status', () => hookStatus(emitScriptPath()))
  ipcMain.handle('hooks:install', () => installHooks(emitScriptPath()))
  ipcMain.handle('hooks:uninstall', () => uninstallHooks(emitScriptPath()))
  ipcMain.handle('sessions:create-dev', () => createDevSession())
  ipcMain.handle('app:info', () => appInfo())
  // External links (e.g. the issue chip → GitHub). https only, as a guard.
  ipcMain.on('app:open-external', (_e, url: string) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url)
  })
  ipcMain.handle('app:relaunch', (_e, opts) => relaunchApp(opts))
  ipcMain.handle('update:staged-pending', () => stagedUpdatePath !== null)
  ipcMain.on('update:apply-staged', () => applyStagedUpdate())
  ipcMain.handle('tmux:available', () => isTmuxAvailable())
  ipcMain.handle('tmux:list', () => listCockpitSessions())
  ipcMain.handle('tmux:kill', (_e, name: string) => {
    killCockpitSession(name)
    return listCockpitSessions()
  })
  // ---- embedded browser IPC ----
  ipcMain.handle('browser:list', (_e, paneId: string) => browserMgr.listTabs(paneId))
  ipcMain.handle('browser:open', (_e, paneId: string, url?: string) => browserMgr.openTab(paneId, url))
  ipcMain.handle('browser:close', (_e, paneId: string, tabId: string) =>
    browserMgr.closeTab(paneId, tabId)
  )
  ipcMain.handle('browser:activate', (_e, paneId: string, tabId: string) =>
    browserMgr.activateTab(paneId, tabId)
  )
  ipcMain.handle('browser:navigate', (_e, paneId: string, tabId: string | null, url: string) =>
    browserMgr.navigate(paneId, tabId, url)
  )
  ipcMain.on('browser:back', (_e, paneId: string, tabId: string | null) =>
    browserMgr.goBack(paneId, tabId)
  )
  ipcMain.on('browser:reload', (_e, paneId: string, tabId: string | null) =>
    browserMgr.reload(paneId, tabId)
  )
  ipcMain.on('browser:set-bounds', (_e, paneId: string, bounds) =>
    browserMgr.setBounds(paneId, bounds)
  )
  ipcMain.on('browser:set-visible', (_e, paneId: string, visible: boolean) =>
    browserMgr.setVisible(paneId, visible)
  )
  // App-level modals ask us to force-hide the native browser overlay so it
  // doesn't paint over the dialog.
  ipcMain.on('browser:suppress-overlay', (_e, suppressed: boolean) =>
    browserMgr.setOverlaySuppressed(suppressed)
  )

  // ---- GitHub issues → dedicated sessions ----
  ipcMain.handle('issues:available', (_e, dir: string) => ghAvailable(expandTilde(dir)))
  ipcMain.handle('issues:list', (_e, dir: string) => listIssues(expandTilde(dir)))
  ipcMain.handle('issues:view', (_e, dir: string, number: number) =>
    viewIssue(expandTilde(dir), number)
  )
  ipcMain.handle('issues:start', (_e, workspaceId: string, number: number, model?: string) =>
    startIssueSession(workspaceId, number, model)
  )
  ipcMain.handle('issues:done', (_e, paneId: string) => finishIssueSession(paneId))
  ipcMain.handle('issues:discard', (_e, paneId: string) => discardIssueSession(paneId))
  ipcMain.handle('issues:labels', (_e, dir: string) => listLabels(expandTilde(dir)))
  ipcMain.handle('issues:create', (_e, dir: string, opts) => createIssue(expandTilde(dir), opts))
  ipcMain.handle('issues:upload-image', (_e, dir: string, opts) =>
    uploadIssueImage(expandTilde(dir), opts)
  )

  // ---- git (workspace push/pull) ----
  ipcMain.handle('git:status', (_e, dir: string, fetch?: boolean) =>
    gitStatus(expandTilde(dir), fetch)
  )
  ipcMain.handle('git:push', (_e, dir: string) => gitPush(expandTilde(dir)))
  ipcMain.handle('git:pull', (_e, dir: string) => gitPull(expandTilde(dir)))

  ipcMain.handle('settings:get', () => getSettings())
  ipcMain.handle('settings:update', (_e, patch: Partial<AppSettings>) => updateSettings(patch))

  // ---- durable UI state (selections, filters, panel open state) ----
  ipcMain.handle('ui:get', () => getUiState())
  ipcMain.on('ui:set', (_e, key: string, value: unknown) => setUiValue(key, value))

  // ---- LAN phone gateway ----
  ipcMain.handle('gateway:info', () =>
    gateway ? { url: gateway.url, token: gateway.token, ip: gateway.ip, port: gateway.port } : null
  )
  ipcMain.handle('dialog:pick-folder', () => pickFolder())
  ipcMain.handle('workspaces:list', () => listAllWorkspaces())
  ipcMain.handle('workspaces:save', (_e, ws: Workspace) => upsertWorkspace(ws))
  ipcMain.handle('workspaces:clone', (_e, opts) => cloneWorkspace(opts))
  ipcMain.handle('workspaces:create-repo', (_e, opts) => createRepoWorkspace(opts))
  ipcMain.handle(
    'workspaces:rename-repo',
    (_e, workspaceId: string, newName: string, renameFolder: boolean) =>
      renameRepoWorkspace(workspaceId, newName, renameFolder)
  )
  ipcMain.handle('workspaces:remove', (_e, id: string) => removeWorkspace(id))
  ipcMain.handle('workspaces:reorder', (_e, orderedIds: string[]) => reorderWorkspaces(orderedIds))
  ipcMain.on('sessions:reorder', (_e, orderedIds: string[]) => manager.reorderSessions(orderedIds))

  // Auto-update wiring (no-op outside a packaged build).
  initUpdater(() => mainWindow)

  // Restore panes from the previous run (resumes Claude conversations where possible).
  manager.restore()

  // Always keep a Cockpit Dev session open (when running in the app's own repo).
  const devAvailable =
    existsSync(join(REPO_ROOT, 'package.json')) && existsSync(join(REPO_ROOT, 'src'))
  if (devAvailable && !manager.list().some((s) => s.kind === 'dev')) {
    createDevSession()
  }

  // With every pane now known (restored + dev), kill any cockpit tmux session
  // that no pane owns — orphans a crash could have left behind.
  manager.sweepOrphanTmux()

  // Same idea for per-issue worktrees: reap dev servers still running inside a
  // worktree no pane owns, and delete husk directories git no longer tracks.
  // Deferred + fire-and-forget so a slow `lsof` never delays the window.
  setTimeout(() => void sweepWorktreeOrphans(), 5000)
}

/**
 * Put idle sessions nobody is looking at to sleep (see SessionManager.sleep).
 * Sessions in a **collapsed** workspace sleep sooner — collapsing one is an
 * explicit "I'm not using this right now". The selected session is always left
 * alone, as is anything mid-task; sleep() enforces both too.
 */
function sweepSleepableSessions(): void {
  if (getFlag('disableAutoSleep')) return
  const activeId = getUiState().activeSessionId as string | undefined
  const collapsed = new Set(getCollapsedWorkspaces())
  const now = Date.now()
  for (const s of manager.list()) {
    if (s.id === activeId || s.status !== 'idle') continue
    const quietFor = now - s.updatedAt
    const limit =
      s.workspaceId && collapsed.has(s.workspaceId) ? COLLAPSED_SLEEP_MS : IDLE_SLEEP_MS
    if (quietFor >= limit && manager.sleep(s.id)) {
      console.log(`[cockpit] slept idle session "${s.name}"`)
    }
  }
}

/** Reap leaked processes / husk dirs in per-issue worktrees nothing owns. */
async function sweepWorktreeOrphans(): Promise<void> {
  try {
    const repoDirs = [
      ...new Set(
        getWorkspaces()
          .map((w) => expandTilde(w.path || ''))
          .filter(Boolean)
      )
    ]
    // Worktrees a live or archived pane still maps to — never touch these.
    // (Archived records are read from the store: the renderer-facing
    // ArchivedSessionInfo deliberately doesn't expose the worktree path.)
    const owned = [
      ...manager.list().map((s) => s.issue?.worktree),
      ...getArchivedSessions().map((a) => a.issue?.worktree)
    ].filter((w): w is string => !!w)
    const { reaped, removed } = await sweepOrphanWorktrees(repoDirs, owned)
    if (reaped || removed) {
      console.log(`[cockpit] worktree sweep: reaped ${reaped} process(es), removed ${removed} husk(s)`)
    }
  } catch (e) {
    console.error('[cockpit] worktree sweep failed:', e)
  }
}

function getSettings(): AppSettings {
  return {
    killTmuxOnQuit: getFlag('killTmuxOnQuit'),
    hideCockpitWorkspace: getFlag('hideCockpitWorkspace'),
    // Stored as an opt-OUT flag so persistence is on by default.
    keepSessionsAlive: !getFlag('disableSessionTmux'),
    collapsedWorkspaces: getCollapsedWorkspaces(),
    // Stored as an opt-OUT so sleeping is on by default.
    autoSleepIdle: !getFlag('disableAutoSleep')
  }
}

function updateSettings(patch: Partial<AppSettings>): AppSettings {
  if (typeof patch.killTmuxOnQuit === 'boolean') setFlag('killTmuxOnQuit', patch.killTmuxOnQuit)
  if (typeof patch.hideCockpitWorkspace === 'boolean')
    setFlag('hideCockpitWorkspace', patch.hideCockpitWorkspace)
  if (typeof patch.keepSessionsAlive === 'boolean')
    setFlag('disableSessionTmux', !patch.keepSessionsAlive)
  if (Array.isArray(patch.collapsedWorkspaces))
    saveCollapsedWorkspaces(patch.collapsedWorkspaces)
  if (typeof patch.autoSleepIdle === 'boolean')
    setFlag('disableAutoSleep', !patch.autoSleepIdle)
  return getSettings()
}

/** The built-in "Cockpit" workspace — the app's own repo, synthesized (never stored). */
function cockpitWorkspace(): Workspace {
  return {
    id: COCKPIT_WORKSPACE_ID,
    name: 'Cockpit',
    path: REPO_ROOT,
    // Dev defaults: plain `claude`, no browser (the dev session is special).
    defaults: { dangerouslySkipPermissions: false, chrome: false, externalChrome: false, extraArgs: '' }
  }
}

/** All workspaces as shown in the UI: built-in Cockpit first (unless hidden), then the user's. */
function listAllWorkspaces(): Workspace[] {
  const devAvailable =
    existsSync(join(REPO_ROOT, 'package.json')) && existsSync(join(REPO_ROOT, 'src'))
  const base = getWorkspaces()
  if (!devAvailable || getFlag('hideCockpitWorkspace')) return base
  return [cockpitWorkspace(), ...base]
}

/** Resolve a workspace by id, including the built-in Cockpit one. */
function findWorkspace(id: string): Workspace | undefined {
  if (id === COCKPIT_WORKSPACE_ID) return cockpitWorkspace()
  return getWorkspaces().find((w) => w.id === id)
}

/** Info about the app's own repo + runtime. */
function appInfo(): {
  version: string
  repoRoot: string
  devAvailable: boolean
  isDev: boolean
  hooksJustInstalled: boolean
} {
  const devAvailable =
    existsSync(join(REPO_ROOT, 'package.json')) && existsSync(join(REPO_ROOT, 'src'))
  return {
    version: app.getVersion(),
    repoRoot: REPO_ROOT,
    devAvailable,
    isDev: !app.isPackaged,
    hooksJustInstalled
  }
}

/** Resolve cwd + default options from a workspace (if any) and spawn a session. */
function createSession(opts?: {
  workspaceId?: string | null
  cwd?: string
  command?: string
  name?: string
  options?: Partial<import('../shared/types.js').SessionOptions>
}): ReturnType<SessionManager['create']> {
  let { cwd, options } = opts ?? {}
  const workspaceId = opts?.workspaceId ?? null
  if (workspaceId) {
    const ws = findWorkspace(workspaceId)
    if (ws) {
      cwd = ws.path
      options = { ...ws.defaults, ...(opts?.options ?? {}) }
    }
  }
  return manager.create({ cwd, command: opts?.command, name: opts?.name, workspaceId, options })
}

/** The special "work on claude-cockpit itself" session, opened in the app's repo. */
function createDevSession(): ReturnType<SessionManager['create']> {
  return manager.create({
    cwd: REPO_ROOT,
    command: 'claude',
    name: 'Cockpit Dev',
    kind: 'dev',
    workspaceId: COCKPIT_WORKSPACE_ID,
    // Plain `claude` for self-development (no skip-permissions / chrome by default).
    options: { dangerouslySkipPermissions: false, chrome: false, externalChrome: false, extraArgs: '' }
  })
}

/**
 * Start a session dedicated to a GitHub issue: isolated worktree + branch, the
 * issue body staged next to the worktree (never committable), and a kickoff
 * prompt so Claude starts with full context. Reuses an existing session for the
 * same issue instead of duplicating.
 */
async function startIssueSession(
  workspaceId: string,
  number: number,
  model?: string
): Promise<import('../shared/types.js').TerminalSession> {
  const ws = findWorkspace(workspaceId)
  if (!ws) throw new Error('workspace not found')
  const repoDir = expandTilde(ws.path)

  const existing = manager
    .list()
    .find((s) => s.issue && s.issue.repoDir === repoDir && s.issue.number === number)
  if (existing && existing.status !== 'exited') return existing
  // A dead pane for this issue (e.g. a failed launch) gets replaced, not reused.
  if (existing) manager.close(existing.id)

  const issue = await viewIssue(repoDir, number)
  const { worktree, branch } = await createIssueWorktree(repoDir, number, issue.title)

  const ref: IssueRef = { number, title: issue.title, url: issue.url, branch, worktree, repoDir }
  // The session gets the ENTIRE issue context inline, and plans before implementing.
  const comments = issue.comments.length
    ? `\n\nIssue comments:\n${issue.comments.map((c) => `[${c.author}]\n${c.body}`).join('\n\n')}`
    : ''
  const prompt =
    `You are working on GitHub issue #${number}: "${issue.title}" (${issue.url}).\n\n` +
    `Issue body:\n${issue.body.trim() || '(no description)'}${comments}\n\n` +
    `This directory is an isolated git worktree on branch ${branch}; ` +
    `your work is merged to the default branch separately when the user presses Done.\n\n` +
    `First: analyze the issue and present a concise plan — approach, files you expect to touch, ` +
    `and any risks or open questions. Wait for my confirmation before implementing.\n\n` +
    `After implementing, VALIDATE the fix yourself before calling it ready — do whatever you ` +
    `reasonably can to confirm it actually works, not just that the code looks right: run the ` +
    `project's build / tests / typecheck if they exist, and exercise the specific behavior the ` +
    `issue describes. If this is a web app, open it in your embedded browser and visually inspect ` +
    `the change really works (browser_open_tab / browser_navigate); if it's a desktop or CLI app, ` +
    `actually run it.\n\n` +
    `Then leave the fix OPEN and ready for me to review interactively — by default surface the ` +
    `running result so I can see it immediately: for a web app, load the relevant page in the ` +
    `embedded browser; for another app, launch it (externally if it can't run embedded). If it ` +
    `isn't obvious how I'd want to validate or review this change, ASK me how before finishing ` +
    `rather than guessing.\n\n` +
    `Once it's validated and committed here with clear messages, say it's ready — ` +
    `the user will press Done to merge and close the issue.`

  // The full kickoff (issue body + comments can be large) goes in a git-ignored
  // file, NOT the launch command: a big body inlined into `tmux new-session …
  // claude '<body>'` trips tmux's command-length limit ("command too long") and
  // the pane exits. The launch prompt is a short pointer to that file.
  writeFileSync(join(worktree, TASK_FILE), prompt, 'utf8')
  const pointer =
    `Your complete task is in the file ${TASK_FILE} in this directory — read it in full now ` +
    `and follow it exactly. It describes GitHub issue #${number}. ` +
    `(It's Cockpit-generated and git-ignored; don't commit or edit it.)`

  return manager.create({
    cwd: worktree,
    command: 'claude',
    // The #N chip already shows the number — the name is just the title.
    name: issue.title.slice(0, 60),
    workspaceId,
    options: model ? { ...ws.defaults, model } : ws.defaults,
    issue: ref,
    initialPrompt: pointer
  })
}

/**
 * The Done flow for an issue session: rebase → land on the default branch →
 * close the issue with a summary comment → retire the session. `dirty` and
 * `conflict` outcomes are typed INTO the session so its Claude fixes the state,
 * then Done is pressed again.
 */
async function finishIssueSession(paneId: string): Promise<IssueDoneResult> {
  const s = manager.list().find((x) => x.id === paneId)
  if (!s?.issue) return { ok: false, status: 'error', message: 'This session has no issue mapped.' }
  const { repoDir, worktree, branch, number } = s.issue

  const res = await finishIssueWorktree(repoDir, worktree, branch)
  if (res.status === 'dirty') {
    // sendPrompt types this then submits with a SEPARATE delayed Enter (a \r in the
    // same burst is treated as pasted text and won't submit). One line, no newlines.
    manager.sendPrompt(
      paneId,
      `Done was pressed for issue #${number}, but this worktree has uncommitted changes. ` +
        `Review them and either commit everything with clear messages or discard scratch files. ` +
        `Then make sure the fix is validated and leave it open for me to review — if it's a web app, ` +
        `open it in your embedded browser on the relevant page; otherwise run the app — then say "ready" or press Done again.`
    )
    res.message = `Issue #${number}: uncommitted changes — asked the session to commit/clean up and ready it for review, then press Done again.`
    return res
  }
  if (res.status === 'conflict') {
    // Hand the resolution to the session's Claude: finish the paused rebase, then
    // re-validate (the merge can change behavior) and surface the app for testing.
    manager.sendPrompt(
      paneId,
      `Done was pressed for issue #${number}, but rebasing your branch onto the default branch hit merge conflicts and the rebase is now paused in this worktree. ` +
        `Please resolve it yourself: run 'git status' to see the conflicted files, resolve each conflict carefully, 'git add' the resolved files, ` +
        `and run 'git rebase --continue' (repeat until the rebase finishes). ` +
        `Because merging in the latest default branch can change behavior, then re-validate the fix — run the build/tests and exercise the issue's behavior — ` +
        `and load the app up so I can test it interactively: for a web app, open it in your embedded browser and leave it on the relevant page; otherwise run the app. ` +
        `Tell me what you had to change to resolve the conflicts and confirm it still works, then I'll press Done again to merge.`
    )
    res.message = `Merge conflicts on issue #${number} — asked the session to resolve, re-validate, and load the app for you to test, then press Done again.`
    return res
  }
  if (res.status === 'nothing') {
    // No commits: the issue turned out to be a duplicate, or needed no code.
    // Nothing to merge — tell the renderer so it can offer to discard instead,
    // and say whether the issue still needs closing on GitHub.
    const open = await issueIsOpen(repoDir, number)
    res.issueOpen = open
    res.message =
      `Issue #${number}: no commits on the branch — nothing to merge.` +
      (open === true ? ` Issue #${number} is still open on GitHub.` : '')
    return res
  }
  if (res.status !== 'merged') return res

  // Close the issue with a summary; a failure here shouldn't undo the merge.
  try {
    await closeIssue(
      repoDir,
      number,
      `Completed via a Claude Cockpit session.\n\nCommits merged:\n${res.summary || '(none)'}`
    )
  } catch (e) {
    res.message += ` (Issue close failed: ${(e as Error).message} — close it manually.)`
  }
  manager.close(paneId)
  return res
}

/**
 * Retire an issue session that produced nothing to merge (a duplicate, or an
 * issue that needed no code change): drop its worktree + branch and close the
 * pane. `discardIssueWorktree` refuses if the branch has commits, so real work
 * can't be thrown away this way — those still go through Done.
 */
async function discardIssueSession(paneId: string): Promise<{ ok: boolean; message: string }> {
  const s = manager.list().find((x) => x.id === paneId)
  if (!s?.issue) return { ok: false, message: 'This session has no issue mapped.' }
  const { repoDir, worktree, branch } = s.issue
  const res = await discardIssueWorktree(repoDir, worktree, branch)
  if (!res.ok) return res
  manager.close(paneId)
  return res
}

/** Native folder picker; returns the chosen absolute path or null. */
async function pickFolder(): Promise<string | null> {
  const res = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
    title: 'Choose a workspace folder'
  })
  return res.canceled || !res.filePaths[0] ? null : res.filePaths[0]
}

/** Create or update a workspace (upsert by id); returns the full list. */
function upsertWorkspace(ws: Workspace): Workspace[] {
  // The built-in Cockpit workspace is synthesized — not editable/storable.
  if (ws.id === COCKPIT_WORKSPACE_ID) return listAllWorkspaces()
  // Normalize a hand-typed `~/...` path so sessions spawn in a real dir.
  ws = { ...ws, path: expandTilde(ws.path) }
  const list = getWorkspaces()
  const i = list.findIndex((w) => w.id === ws.id)
  if (i === -1) list.push(ws)
  else list[i] = ws
  saveWorkspaces(list)
  return listAllWorkspaces()
}

/** `owner/repo` shorthand → a GitHub https URL; otherwise pass the URL through. */
function normalizeRepoUrl(raw: string): string {
  const s = raw.trim()
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return `https://github.com/${s}.git`
  return s
}

/** The repo/directory name a clone URL would produce (e.g. `.../foo.git` → `foo`). */
function repoNameFromUrl(url: string): string {
  const m = url.replace(/\/+$/, '').match(/([^/]+?)(\.git)?$/)
  return (m && m[1]) || 'repo'
}

/**
 * Clone a GitHub repo and create a workspace pointed at it. `dir` is the clone
 * destination (must not exist); when omitted we clone into `~/<repo-name>`. Any
 * failure (bad URL, private repo, existing dir) returns `ok:false` with a short
 * message so the dialog can stay open and show it.
 */
async function cloneWorkspace(opts: {
  url: string
  dir?: string
  name?: string
  defaults: SessionOptions
}): Promise<{ ok: boolean; message?: string; workspaces: Workspace[]; workspace?: Workspace }> {
  const url = normalizeRepoUrl(opts.url || '')
  if (!url) return { ok: false, message: 'Enter a GitHub repo URL.', workspaces: listAllWorkspaces() }
  const repoName = repoNameFromUrl(url)
  const dir = expandTilde((opts.dir || join(homedir(), repoName)).trim())
  if (existsSync(dir)) {
    return { ok: false, message: `That folder already exists:\n${dir}`, workspaces: listAllWorkspaces() }
  }
  const res = await gitClone(url, dir)
  if (!res.ok) return { ok: false, message: res.message, workspaces: listAllWorkspaces() }
  const ws: Workspace = {
    id: randomUUID(),
    name: (opts.name || '').trim() || repoName,
    path: dir,
    defaults: opts.defaults
  }
  return { ok: true, workspaces: upsertWorkspace(ws), workspace: ws }
}

/**
 * Create a brand-new GitHub repo under the authenticated account, clone it into
 * `<parentDir>/<name>`, and create a workspace pointed at the checkout. Surfaces
 * gh errors (not authed, name taken, missing `repo` scope) as `ok:false`.
 */
async function createRepoWorkspace(opts: {
  name: string
  private: boolean
  parentDir?: string
  description?: string
  workspaceName?: string
  defaults: SessionOptions
}): Promise<{ ok: boolean; message?: string; workspaces: Workspace[]; workspace?: Workspace }> {
  const repoName = (opts.name || '').trim()
  if (!/^[\w.-]+$/.test(repoName)) {
    return {
      ok: false,
      message: 'Repo name can only contain letters, numbers, and - . _',
      workspaces: listAllWorkspaces()
    }
  }
  const parent = expandTilde((opts.parentDir || '~').trim() || '~')
  const dir = join(parent, repoName)
  if (existsSync(dir)) {
    return { ok: false, message: `That folder already exists:\n${dir}`, workspaces: listAllWorkspaces() }
  }
  try {
    mkdirSync(parent, { recursive: true })
  } catch {
    /* gh will surface a clearer error if the parent is unusable */
  }
  const res = await createRepo(parent, repoName, {
    private: opts.private,
    description: opts.description
  })
  if (!res.ok) return { ok: false, message: res.message, workspaces: listAllWorkspaces() }
  const ws: Workspace = {
    id: randomUUID(),
    name: (opts.workspaceName || '').trim() || repoName,
    path: dir,
    defaults: opts.defaults
  }
  return { ok: true, workspaces: upsertWorkspace(ws), workspace: ws }
}

/**
 * Rename a workspace's GitHub repo (`gh repo rename`), then optionally rename the
 * local folder to match and re-point the workspace + its live sessions. Follows
 * the workspace label when it was the default (old repo/folder name). Returns the
 * updated list (always) plus `ok:false` + message on failure. Partial state is
 * possible (repo renamed but folder move failed) — the message says so.
 */
async function renameRepoWorkspace(
  workspaceId: string,
  newName: string,
  renameFolder: boolean
): Promise<{ ok: boolean; message?: string; workspaces: Workspace[] }> {
  const ws = getWorkspaces().find((w) => w.id === workspaceId)
  if (!ws || !ws.path) {
    return { ok: false, message: 'This workspace has no repo folder.', workspaces: listAllWorkspaces() }
  }
  if (!/^[\w.-]+$/.test(newName)) {
    return {
      ok: false,
      message: 'Repo name can only contain letters, numbers, and - . _',
      workspaces: listAllWorkspaces()
    }
  }
  const oldPath = expandTilde(ws.path)
  const oldBase = basename(oldPath)

  const r = await renameRepo(oldPath, newName)
  if (!r.ok) return { ok: false, message: r.message, workspaces: listAllWorkspaces() }

  // Follow the label if it wasn't customised away from the old repo/folder name.
  let updated: Workspace = ws.name === oldBase ? { ...ws, name: newName } : { ...ws }

  if (renameFolder && oldBase !== newName) {
    const newPath = join(dirname(oldPath), newName)
    if (existsSync(newPath)) {
      upsertWorkspace(updated)
      return {
        ok: false,
        message: `Repo renamed on GitHub, but a folder named "${newName}" already exists — left the folder as-is.`,
        workspaces: listAllWorkspaces()
      }
    }
    try {
      // rename(2): safe even with sessions' cwd inside — the running processes keep
      // their cwd via the moved inode (POSIX). We just re-point the recorded paths.
      renameSync(oldPath, newPath)
    } catch (e) {
      upsertWorkspace(updated)
      return {
        ok: false,
        message: `Repo renamed on GitHub, but the folder couldn't be moved: ${(e as Error).message}`,
        workspaces: listAllWorkspaces()
      }
    }
    updated = { ...updated, path: newPath }
    manager.repointCwd(oldPath, newPath)
  }

  return { ok: true, workspaces: upsertWorkspace(updated) }
}

/** Reorder stored (user) workspaces to match `orderedIds`; unknown/missing keep their tail order. */
function reorderWorkspaces(orderedIds: string[]): Workspace[] {
  const byId = new Map(getWorkspaces().map((w) => [w.id, w]))
  const next: Workspace[] = []
  for (const id of orderedIds) {
    const w = byId.get(id)
    if (w) {
      next.push(w)
      byId.delete(id)
    }
  }
  for (const w of byId.values()) next.push(w) // any not listed → keep, at the end
  saveWorkspaces(next)
  return listAllWorkspaces()
}

/** Remove a workspace by id; returns the remaining list. (Hide Cockpit via Settings instead.) */
function removeWorkspace(id: string): Workspace[] {
  if (id !== COCKPIT_WORKSPACE_ID) {
    // Close its live sessions too — leaving them orphaned in "Other" is confusing.
    manager.closeForWorkspace(id)
    saveWorkspaces(getWorkspaces().filter((w) => w.id !== id))
  }
  return listAllWorkspaces()
}

function runBuild(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(NPM_BIN, ['run', 'build'], { cwd: REPO_ROOT, stdio: 'ignore' })
    child.on('error', reject)
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`build exited ${code}`))
    )
  })
}

/** Persist + relaunch (packaged), optionally rebuilding first. Sessions are already persisted. */
async function relaunchApp(opts?: {
  rebuild?: boolean
}): Promise<{ ok: boolean; message?: string }> {
  if (app.isPackaged) {
    try {
      if (opts?.rebuild) await runBuild()
    } catch (e) {
      return { ok: false, message: `Build failed: ${(e as Error).message}` }
    }
    app.relaunch()
    app.exit(0)
    return { ok: true }
  }
  // Dev: electron-vite owns the process; a hard relaunch would kill the dev server.
  // Code edits already hot-restart the app, so we don't tear it down here.
  return {
    ok: false,
    message:
      'In dev (npm run dev) the app hot-reloads on code changes automatically. ' +
      'Self-relaunch is available in the packaged build.'
  }
}

/**
 * Relaunch into a staged local build (`update-app` already swapped the .app on
 * disk). On macOS we spawn a tiny detached watcher that waits for this process to
 * exit, then reopens the new bundle — mirroring what install-local.sh used to do
 * itself, but triggered when the user chooses to restart rather than immediately.
 * Falls back to Electron's own relaunch elsewhere / when the path is unknown.
 */
function applyStagedUpdate(): void {
  const dest = stagedUpdatePath
  if (IS_MAC && dest) {
    spawn(
      'bash',
      [
        '-c',
        `while pgrep -f "Claude Cockpit.app/Contents/MacOS/" >/dev/null 2>&1; do sleep 1; done; sleep 1; open ${JSON.stringify(dest)}`
      ],
      { detached: true, stdio: 'ignore' }
    ).unref()
    app.quit()
    return
  }
  app.relaunch()
  app.exit(0)
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    backgroundColor: '#14161b',
    // macOS: inset traffic-lights over the renderer. Windows: a hidden title bar
    // with an overlay so the min/max/close controls still render (Linux gets the
    // default frame). `hiddenInset` is macOS-only and would throw elsewhere.
    titleBarStyle: IS_MAC ? 'hiddenInset' : 'hidden',
    titleBarOverlay: IS_MAC ? undefined : { color: '#14161b', symbolColor: '#c8ccd4', height: 36 },
    icon: ICON_PNG,
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      sandbox: false,
      contextIsolation: true
    }
  })

  // Embedded-browser WebContentsViews overlay this window.
  browserMgr?.setWindow(mainWindow)

  const wc = mainWindow.webContents
  const devUrl = process.env.ELECTRON_RENDERER_URL

  const load = (): void => {
    if (devUrl) mainWindow!.loadURL(devUrl)
    else mainWindow!.loadFile(join(__dirname, '../renderer/index.html'))
  }

  // If the renderer is loaded before the dev server is serving (common during a
  // restart triggered by editing cockpit from inside cockpit), retry instead of
  // leaving a blank window. -3 is ERR_ABORTED (a normal navigation), so ignore it.
  let retries = 0
  wc.on('did-fail-load', (_e, code) => {
    if (code === -3 || mainWindow?.isDestroyed()) return
    if (retries++ < 20) setTimeout(load, 300)
  })

  // If the renderer process crashes or hangs, reload it rather than showing black.
  wc.on('render-process-gone', (_e, details) => {
    console.error('[cockpit] renderer gone:', details.reason)
    if (!mainWindow?.isDestroyed() && details.reason !== 'clean-exit') load()
  })
  wc.on('unresponsive', () => {
    console.error('[cockpit] renderer unresponsive — reloading')
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload()
  })

  load()
}

app.whenReady().then(async () => {
  // A Finder/Dock-launched app gets a minimal PATH — restore the user's real one
  // so main-process tools (gh, git, tmux, npm) resolve. Must run before anything
  // shells out (git status, gh issues, tmux probe).
  ensureUserPath()
  // Learn the installed `claude` version before any pane spawns, so each session
  // is stamped with the build it actually launched with.
  await claudeVersion(true)
  // Dock icon (macOS dev) — packaged builds get it from the bundle.
  if (process.platform === 'darwin' && app.dock) {
    const img = nativeImage.createFromPath(ICON_PNG)
    if (!img.isEmpty()) app.dock.setIcon(img)
  }
  await bootstrap()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  monitor?.stop()
  manager?.disposeAll()
  ingest?.close()
  browserRpc?.close()
  sessionsRpc?.close()
  gateway?.close()
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  // Only kill tmux sessions on a real quit if the user opted in. Dev restarts
  // (which SIGTERM the process) generally skip before-quit, so survival is preserved.
  if (getFlag('killTmuxOnQuit')) killAllCockpitSessions()
  monitor?.stop()
  manager?.disposeAll()
  ingest?.close()
  browserRpc?.close()
  sessionsRpc?.close()
  gateway?.close()
})
