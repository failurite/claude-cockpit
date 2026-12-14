import { contextBridge, ipcRenderer } from 'electron'
import type {
  BrowserTab,
  CockpitApi,
  SystemStats,
  TerminalSession,
  UpdateStatus
} from '../shared/types.js'

// Fan-out of broadcast IPC events to per-pane / global subscribers in the renderer.
const dataSubs = new Map<string, Set<(data: string) => void>>()
const resetSubs = new Map<string, Set<() => void>>()
const sessionSubs = new Set<(s: TerminalSession[]) => void>()
const statsSubs = new Set<(s: SystemStats) => void>()
const updateSubs = new Set<(s: UpdateStatus) => void>()
const stagedSubs = new Set<() => void>()
const browserTabSubs = new Set<(paneId: string, tabs: BrowserTab[]) => void>()
const refocusSubs = new Set<() => void>()

ipcRenderer.on('pty:data', (_e, paneId: string, data: string) => {
  dataSubs.get(paneId)?.forEach((cb) => cb(data))
})
ipcRenderer.on('pty:reset', (_e, paneId: string) => {
  resetSubs.get(paneId)?.forEach((cb) => cb())
})
ipcRenderer.on('sessions:changed', (_e, sessions: TerminalSession[]) => {
  sessionSubs.forEach((cb) => cb(sessions))
})
ipcRenderer.on('system:stats', (_e, stats: SystemStats) => {
  statsSubs.forEach((cb) => cb(stats))
})
ipcRenderer.on('updates:status', (_e, s: UpdateStatus) => {
  updateSubs.forEach((cb) => cb(s))
})
ipcRenderer.on('update:staged', () => {
  stagedSubs.forEach((cb) => cb())
})
ipcRenderer.on('browser:tabs', (_e, paneId: string, tabs: BrowserTab[]) => {
  browserTabSubs.forEach((cb) => cb(paneId, tabs))
})
ipcRenderer.on('terminal:refocus', () => {
  refocusSubs.forEach((cb) => cb())
})

const api: CockpitApi = {
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  createSession: (opts) => ipcRenderer.invoke('sessions:create', opts),
  createDevSession: () => ipcRenderer.invoke('sessions:create-dev'),
  closeSession: (id) => ipcRenderer.invoke('sessions:close', id),
  reorderSessions: (orderedIds) => ipcRenderer.send('sessions:reorder', orderedIds),
  restartSession: (id) => ipcRenderer.invoke('sessions:restart', id),
  setBrowserMode: (id, mode) => ipcRenderer.invoke('sessions:set-browser-mode', id, mode),
  closeAllSessions: () => ipcRenderer.invoke('sessions:close-all'),
  restartAllSessions: () => ipcRenderer.invoke('sessions:restart-all'),
  restartOutdatedSessions: (includeDev) => ipcRenderer.invoke('sessions:restart-outdated', includeDev),
  applyModelEverywhere: (model) => ipcRenderer.invoke('sessions:apply-model-all', model),
  claudeVersion: () => ipcRenderer.invoke('claude:version'),
  onClaudeVersion: (cb) => {
    const h = (_e: unknown, v: string | null): void => cb(v)
    ipcRenderer.on('claude:version-changed', h)
    return () => ipcRenderer.removeListener('claude:version-changed', h)
  },
  wakeSession: (id) => ipcRenderer.invoke('sessions:wake', id),
  sleepSession: (id) => ipcRenderer.invoke('sessions:sleep', id),
  renameSession: (id, name) => ipcRenderer.invoke('sessions:rename', id, name),
  setSessionModel: (id, arg) => ipcRenderer.send('sessions:set-model', id, arg),
  archiveSession: (id) => ipcRenderer.invoke('sessions:archive', id),
  archivedSessions: () => ipcRenderer.invoke('sessions:archived-list'),
  restoreArchivedSession: (archivedId) => ipcRenderer.invoke('sessions:restore-archived', archivedId),
  deleteArchivedSession: (archivedId) => ipcRenderer.invoke('sessions:delete-archived', archivedId),
  write: (id, data) => ipcRenderer.send('pty:write', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  attach: (id) => ipcRenderer.invoke('pty:attach', id),
  onData: (id, cb) => {
    let set = dataSubs.get(id)
    if (!set) dataSubs.set(id, (set = new Set()))
    set.add(cb)
    return () => set!.delete(cb)
  },
  onReset: (id, cb) => {
    let set = resetSubs.get(id)
    if (!set) resetSubs.set(id, (set = new Set()))
    set.add(cb)
    return () => set!.delete(cb)
  },
  onSessionsChanged: (cb) => {
    sessionSubs.add(cb)
    return () => sessionSubs.delete(cb)
  },
  onSystemStats: (cb) => {
    statsSubs.add(cb)
    return () => statsSubs.delete(cb)
  },
  onRefocusTerminal: (cb) => {
    refocusSubs.add(cb)
    return () => refocusSubs.delete(cb)
  },
  hooks: {
    status: () => ipcRenderer.invoke('hooks:status'),
    install: () => ipcRenderer.invoke('hooks:install'),
    uninstall: () => ipcRenderer.invoke('hooks:uninstall')
  },
  pickFolder: () => ipcRenderer.invoke('dialog:pick-folder'),
  workspaces: {
    list: () => ipcRenderer.invoke('workspaces:list'),
    save: (ws) => ipcRenderer.invoke('workspaces:save', ws),
    createFromRepo: (opts) => ipcRenderer.invoke('workspaces:clone', opts),
    createRepo: (opts) => ipcRenderer.invoke('workspaces:create-repo', opts),
    renameRepo: (workspaceId, newName, renameFolder) =>
      ipcRenderer.invoke('workspaces:rename-repo', workspaceId, newName, renameFolder),
    reorder: (orderedIds) => ipcRenderer.invoke('workspaces:reorder', orderedIds),
    remove: (id) => ipcRenderer.invoke('workspaces:remove', id)
  },
  appInfo: () => ipcRenderer.invoke('app:info'),
  openExternal: (url) => ipcRenderer.send('app:open-external', url),
  relaunchApp: (opts) => ipcRenderer.invoke('app:relaunch', opts),
  tmux: {
    available: () => ipcRenderer.invoke('tmux:available'),
    list: () => ipcRenderer.invoke('tmux:list'),
    kill: (name) => ipcRenderer.invoke('tmux:kill', name)
  },
  browser: {
    listTabs: (paneId) => ipcRenderer.invoke('browser:list', paneId),
    openTab: (paneId, url) => ipcRenderer.invoke('browser:open', paneId, url),
    closeTab: (paneId, tabId) => ipcRenderer.invoke('browser:close', paneId, tabId),
    activateTab: (paneId, tabId) => ipcRenderer.invoke('browser:activate', paneId, tabId),
    navigate: (paneId, tabId, url) => ipcRenderer.invoke('browser:navigate', paneId, tabId, url),
    back: (paneId, tabId) => ipcRenderer.send('browser:back', paneId, tabId),
    reload: (paneId, tabId) => ipcRenderer.send('browser:reload', paneId, tabId),
    setBounds: (paneId, bounds) => ipcRenderer.send('browser:set-bounds', paneId, bounds),
    setVisible: (paneId, visible) => ipcRenderer.send('browser:set-visible', paneId, visible),
    setOverlaySuppressed: (suppressed) =>
      ipcRenderer.send('browser:suppress-overlay', suppressed),
    onTabsChanged: (cb) => {
      browserTabSubs.add(cb)
      return () => browserTabSubs.delete(cb)
    }
  },
  issues: {
    available: (dir) => ipcRenderer.invoke('issues:available', dir),
    list: (dir) => ipcRenderer.invoke('issues:list', dir),
    view: (dir, number) => ipcRenderer.invoke('issues:view', dir, number),
    start: (workspaceId, number, model) =>
      ipcRenderer.invoke('issues:start', workspaceId, number, model),
    done: (paneId) => ipcRenderer.invoke('issues:done', paneId),
    discard: (paneId) => ipcRenderer.invoke('issues:discard', paneId),
    labels: (dir) => ipcRenderer.invoke('issues:labels', dir),
    create: (dir, opts) => ipcRenderer.invoke('issues:create', dir, opts),
    uploadImage: (dir, opts) => ipcRenderer.invoke('issues:upload-image', dir, opts)
  },
  git: {
    status: (dir, fetch) => ipcRenderer.invoke('git:status', dir, fetch),
    push: (dir) => ipcRenderer.invoke('git:push', dir),
    pull: (dir) => ipcRenderer.invoke('git:pull', dir)
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch) => ipcRenderer.invoke('settings:update', patch)
  },
  ui: {
    get: () => ipcRenderer.invoke('ui:get'),
    set: (key, value) => ipcRenderer.send('ui:set', key, value)
  },
  gateway: {
    info: () => ipcRenderer.invoke('gateway:info')
  },
  updates: {
    status: () => ipcRenderer.invoke('updates:status'),
    check: () => ipcRenderer.invoke('updates:check'),
    install: () => ipcRenderer.invoke('updates:install'),
    onStatus: (cb) => {
      updateSubs.add(cb)
      return () => updateSubs.delete(cb)
    },
    stagedPending: () => ipcRenderer.invoke('update:staged-pending'),
    applyStaged: () => ipcRenderer.send('update:apply-staged'),
    onStaged: (cb) => {
      stagedSubs.add(cb)
      return () => stagedSubs.delete(cb)
    }
  }
}

contextBridge.exposeInMainWorld('cockpit', api)
