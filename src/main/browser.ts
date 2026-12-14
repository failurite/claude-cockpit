import { EventEmitter } from 'events'
import { WebContentsView, BrowserWindow, session, type WebContents } from 'electron'
import type { BrowserTab, BrowserBounds } from '../shared/types.js'

/** Where a freshly-opened tab points when no URL is given. */
const HOME = 'about:blank'

/** How long a screenshot may take before we call the tab unpaintable. */
const CAPTURE_TIMEOUT_MS = 5000
/** Bound on a single CDP input command — a never-painted view can swallow one. */
const INPUT_TIMEOUT_MS = 3000

/** What an agent action targets: a CSS selector, visible text, or viewport coordinates. */
export interface BrowserTarget {
  selector?: string
  /** Visible text (or aria-label/value) of the element; exact match preferred. */
  text?: string
  /** Viewport CSS px — the same space as browser_screenshot's image. */
  x?: number
  y?: number
}

/** Where `locateScript` found an element (viewport CSS px), or null. */
interface Located {
  x: number
  y: number
  w: number
  h: number
  /** elementFromPoint at the centre is the element (not covered by an overlay). */
  onTop: boolean
  desc: string
}

/**
 * Page-side script: find the target element (first *visible* selector match, or
 * the deepest visible element whose text matches), scroll it into view, stash it
 * as `window.__cockpitTarget` for follow-up scripts, and return its centre.
 */
function locateScript(t: BrowserTarget): string {
  return `(() => {
    const sel = ${JSON.stringify(t.selector ?? null)}, text = ${JSON.stringify(t.text ?? null)}
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase()
    // "Shown" = rendered at all; "sized" also has a box. Prefer sized, but a tab
    // that isn't on screen can lay out at 0×0, so fall back to merely shown.
    const shown = (e) => {
      const cs = getComputedStyle(e)
      return cs.display !== 'none' && cs.visibility !== 'hidden'
    }
    const sized = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    const pick = (list) => list.find(sized) || list[0] || null
    let el = null
    if (sel) {
      const all = [...document.querySelectorAll(sel)]
      el = pick(all.filter(shown)) || all[0] || null
    } else if (text) {
      const want = norm(text)
      const label = (e) => norm(e.innerText || e.value || e.getAttribute('aria-label') || e.title)
      const cands = [...document.querySelectorAll('body *')].filter(
        (e) => !['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(e.tagName) && shown(e))
      const exact = cands.filter((e) => label(e) === want)
      const pool = exact.length ? exact : cands.filter((e) => label(e).includes(want))
      // Deepest match: a button and its inner span share text — click the span,
      // its events bubble to the button.
      el = pick(pool.filter((e) => !pool.some((o) => o !== e && e.contains(o))))
    }
    if (!el) return null
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const r = el.getBoundingClientRect()
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    const hit = document.elementFromPoint(x, y)
    window.__cockpitTarget = el
    const t = (el instanceof HTMLSelectElement ? el.selectedOptions[0]?.text
      : el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
    return { x, y, w: r.width, h: r.height,
      onTop: !!hit && (hit === el || el.contains(hit) || hit.contains(el)),
      desc: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (t ? ' "' + t.slice(0, 60) + '"' : '') }
  })()`
}

/**
 * Page-side fallback click on `window.__cockpitTarget` when real input can't be
 * used (tab not on screen, or the element is covered): the full pointer/mouse
 * sequence, not just el.click() — custom widgets (react-select etc.) open on
 * mousedown and never see a bare click().
 */
const DOM_CLICK = `(() => {
  const el = window.__cockpitTarget
  if (!el) return false
  const r = el.getBoundingClientRect()
  const o = { bubbles: true, cancelable: true, composed: true, view: window, button: 0,
    clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }
  const p = { ...o, pointerType: 'mouse', isPrimary: true, pointerId: 1 }
  el.dispatchEvent(new PointerEvent('pointerdown', { ...p, buttons: 1 }))
  el.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 }))
  if (typeof el.focus === 'function') el.focus()
  el.dispatchEvent(new PointerEvent('pointerup', p))
  el.dispatchEvent(new MouseEvent('mouseup', o))
  el.click()
  return true
})()`

/** CDP key descriptions for the named keys browser_press_key accepts. */
const NAMED_KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Tab: { code: 'Tab', vk: 9 },
  Escape: { code: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', vk: 8 },
  Delete: { code: 'Delete', vk: 46 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  PageUp: { code: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', vk: 34 },
  Space: { code: 'Space', vk: 32, text: ' ' }
}
const MODIFIER_BITS: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 }

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> => {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    p,
    new Promise<typeof TIMED_OUT>((r) => (timer = setTimeout(() => r(TIMED_OUT), ms)))
  ]).finally(() => clearTimeout(timer))
}
const TIMED_OUT = Symbol('timed out')

/**
 * Shared, persistent profile for every embedded tab across all sessions: logins
 * and cookies survive restarts, so you sign into Google (or any site) ONCE in
 * the embedded browser and stay authenticated everywhere in Cockpit. (We never
 * import Chrome's saved passwords — that store is OS-keychain encrypted and not
 * exposed to apps; embedded Chromium also has no password-manager autofill.)
 */
const PARTITION = 'persist:cockpit-browser'

interface Tab {
  id: string
  /**
   * null = **discarded**: the WebContentsView (a whole Chromium renderer
   * process) has been torn down to reclaim memory, but the tab record — id,
   * title, url — lives on. Any access path recreates it via `ensureView()`, so
   * discarding is invisible apart from a reload. Mirrors Chrome's tab discarding.
   */
  view: WebContentsView | null
  title: string
  url: string
  loading: boolean
  /** ms epoch when this tab was last visible; drives idle discarding. */
  lastShown: number
  /** This load was started by the agent (RPC), not the user — bounce focus back
   *  to the host window when it finishes so it can't steal terminal typing. */
  agentLoad?: boolean
}

interface PaneBrowser {
  tabs: Tab[]
  activeTabId: string | null
  bounds: BrowserBounds | null
}

/**
 * Owns each session's embedded browser: a set of WebContentsViews (= tabs)
 * overlaid on the main window. Only the *foreground* pane's *active* tab is
 * shown, positioned over the rectangle the renderer reserves for it. Claude
 * drives tabs out-of-process via the browser RPC endpoint (see browser-rpc.ts).
 *
 * Emits: 'tabs' (paneId, BrowserTab[]) whenever a pane's tab set/state changes.
 */
export class BrowserManager extends EventEmitter {
  private panes = new Map<string, PaneBrowser>()
  private win: BrowserWindow | null = null
  /** The single pane whose browser is currently visible (others are hidden). */
  private foreground: string | null = null
  /**
   * When true, ALL browser views are force-hidden regardless of foreground —
   * used while an app-level modal (e.g. a workspace dialog) is open, since a
   * native WebContentsView always paints over renderer HTML and would otherwise
   * cover the modal.
   */
  private suppressed = false
  private seq = 0

  constructor() {
    super()
    // Present as plain Chrome (drop the "Electron"/app tokens) so sign-in pages —
    // notably Google — don't reject the embedded browser as "not secure".
    const ses = session.fromPartition(PARTITION)
    const ua = ses
      .getUserAgent()
      .replace(/ Claude Cockpit\/\S+/, '')
      .replace(/ Electron\/\S+/, '')
    ses.setUserAgent(ua)
  }

  /** The window WebContentsViews attach to. Set once the main window exists. */
  setWindow(win: BrowserWindow): void {
    this.win = win
    // Attach any views created before the window existed (e.g. restored on boot,
    // since restore() runs before createWindow()).
    for (const pb of this.panes.values()) {
      for (const t of pb.tabs) if (t.view) win.contentView.addChildView(t.view)
    }
    this.relayout()
  }

  /** Reopen a set of persisted tabs for a pane, preserving which one was active. */
  async restoreTabs(paneId: string, tabs: { url: string; active: boolean }[]): Promise<void> {
    let activeId: string | null = null
    for (const t of tabs) {
      const opened = await this.openTab(paneId, t.url)
      if (t.active) activeId = opened.id
    }
    if (activeId) this.activateTab(paneId, activeId)
  }

  // ---- public API (mirrors CockpitApi.browser) ----------------------------

  listTabs(paneId: string): BrowserTab[] {
    const pb = this.panes.get(paneId)
    if (!pb) return []
    return pb.tabs.map((t) => this.toPublic(pb, t))
  }

  async openTab(paneId: string, url = HOME, agent = false): Promise<BrowserTab> {
    const pb = this.ensure(paneId)
    const tab: Tab = {
      id: `tab-${++this.seq}`,
      view: null,
      title: url,
      url,
      loading: true,
      lastShown: Date.now(),
      agentLoad: agent
    }
    pb.tabs.push(tab)
    pb.activeTabId = tab.id
    this.attachView(paneId, tab, url)
    this.relayout()
    this.emitTabs(paneId)
    return this.toPublic(pb, tab)
  }

  /**
   * Create (or re-create) a tab's WebContentsView and wire its listeners, then
   * start loading `loadUrl`. Shared by openTab and the un-discard path, so a
   * revived tab behaves exactly like a fresh one.
   */
  private attachView(paneId: string, tab: Tab, loadUrl: string | null): WebContentsView {
    const view = new WebContentsView({ webPreferences: { partition: PARTITION } })
    tab.view = view

    const wc = view.webContents
    const sync = (): void => this.emitTabs(paneId)
    wc.on('page-title-updated', (_e, title) => {
      tab.title = title
      sync()
    })
    wc.on('did-start-loading', () => {
      tab.loading = true
      sync()
    })
    wc.on('did-stop-loading', () => {
      tab.loading = false
      tab.url = wc.getURL()
      tab.title = wc.getTitle() || tab.url
      // A page load grabs OS keyboard focus for this native view. If the agent
      // (not the user) triggered it, hand focus back to the host window so it
      // can't interrupt the user typing in a terminal.
      if (tab.agentLoad) {
        tab.agentLoad = false
        this.focusHost()
      }
      sync()
    })
    // SPA / anchor navigations don't fire did-stop-loading, but they DO change
    // history — re-sync so the back button's enabled state stays accurate.
    wc.on('did-navigate-in-page', () => {
      tab.url = wc.getURL()
      sync()
    })
    // Keep navigations the page initiates (links, redirects) in this same view.
    wc.setWindowOpenHandler(({ url: target }) => {
      void wc.loadURL(target)
      return { action: 'deny' }
    })

    if (this.win) this.win.contentView.addChildView(view)
    if (loadUrl) void this.safeLoad(tab, loadUrl)
    return view
  }

  /**
   * The view for a tab, re-creating it (and reloading its URL) if it was
   * discarded. Every path that needs a live renderer goes through here, so a
   * discarded tab transparently wakes on user *or* agent access.
   */
  private ensureView(paneId: string, tab: Tab): WebContentsView {
    if (tab.view) return tab.view
    const view = this.attachView(paneId, tab, tab.url)
    this.relayout()
    this.emitTabs(paneId)
    return view
  }

  /**
   * Tear down a tab's renderer process but keep the tab (and its URL). This is
   * the main memory lever: each live tab is a full Chromium process, and with 15
   * tabs open the browser family held ~1.95 GB even though only one is ever
   * visible. Never discards the tab the user is currently looking at.
   */
  discardTab(paneId: string, tabId: string): boolean {
    const pb = this.panes.get(paneId)
    const tab = pb?.tabs.find((t) => t.id === tabId)
    if (!pb || !tab || !tab.view) return false
    const isVisible = this.foreground === paneId && pb.activeTabId === tab.id && !this.suppressed
    if (isVisible) return false
    this.destroyView(tab)
    tab.view = null
    tab.loading = false
    this.emitTabs(paneId)
    return true
  }

  /**
   * Discard every tab that hasn't been visible for `idleMs` (and every tab in a
   * pane that isn't the foreground). Returns how many were discarded.
   *
   * Only ONE tab is ever visible in Cockpit, so the rest are pure overhead: they
   * keep running page JS, timers, and websockets (several of ours point at local
   * dev servers with live HMR sockets) for as long as the app is open.
   */
  sweepIdleTabs(idleMs: number): number {
    const now = Date.now()
    let discarded = 0
    for (const [paneId, pb] of this.panes) {
      for (const tab of pb.tabs) {
        if (!tab.view) continue
        const isVisible =
          this.foreground === paneId && pb.activeTabId === tab.id && !this.suppressed
        if (isVisible) {
          tab.lastShown = now
          continue
        }
        if (now - tab.lastShown >= idleMs && this.discardTab(paneId, tab.id)) discarded++
      }
    }
    return discarded
  }

  /** Discard all of a pane's tabs now (used when a session goes to sleep). */
  discardPane(paneId: string): number {
    const pb = this.panes.get(paneId)
    if (!pb) return 0
    let n = 0
    for (const tab of pb.tabs) if (this.discardTab(paneId, tab.id)) n++
    return n
  }

  closeTab(paneId: string, tabId: string): BrowserTab[] {
    const pb = this.panes.get(paneId)
    if (!pb) return []
    const i = pb.tabs.findIndex((t) => t.id === tabId)
    if (i === -1) return this.listTabs(paneId)
    const [tab] = pb.tabs.splice(i, 1)
    this.destroyView(tab)
    if (pb.activeTabId === tabId) pb.activeTabId = pb.tabs[Math.max(0, i - 1)]?.id ?? null
    this.relayout()
    this.emitTabs(paneId)
    return this.listTabs(paneId)
  }

  activateTab(paneId: string, tabId: string): BrowserTab[] {
    const pb = this.panes.get(paneId)
    const tab = pb?.tabs.find((t) => t.id === tabId)
    if (pb && tab) {
      pb.activeTabId = tabId
      this.ensureView(paneId, tab) // revive it if it was discarded
      this.relayout()
      this.emitTabs(paneId)
    }
    return this.listTabs(paneId)
  }

  async navigate(paneId: string, tabId: string | null, url: string, agent = false): Promise<void> {
    const tab = this.resolveTab(paneId, tabId)
    if (!tab) throw new Error('no such tab')
    tab.agentLoad = agent // did-stop-loading bounces focus to the host if agent-driven
    await this.safeLoad(tab, url)
  }

  /** Step back in a tab's history (no-op at the start of history). */
  goBack(paneId: string, tabId: string | null): void {
    const tab = this.resolveTab(paneId, tabId)
    if (!tab) return
    const wc = this.ensureView(paneId, tab).webContents
    if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
  }

  /** Reload a tab (the loading flag + url sync via the existing wc listeners). */
  reload(paneId: string, tabId: string | null): void {
    const tab = this.resolveTab(paneId, tabId)
    if (tab) this.ensureView(paneId, tab).webContents.reload()
  }

  setBounds(paneId: string, bounds: BrowserBounds | null): void {
    const pb = this.ensure(paneId)
    pb.bounds = bounds
    this.relayout()
  }

  /** Make `paneId` the foreground browser (visible == true) or hide it. */
  setVisible(paneId: string, visible: boolean): void {
    if (visible) this.foreground = paneId
    else if (this.foreground === paneId) this.foreground = null
    this.relayout()
  }

  /**
   * Force-hide every browser view (suppressed=true) or resume normal layout
   * (false). Called when an app-level modal opens/closes so the native overlay
   * doesn't paint over it.
   */
  setOverlaySuppressed(suppressed: boolean): void {
    if (this.suppressed === suppressed) return
    this.suppressed = suppressed
    this.relayout()
  }

  /** Drop a pane's whole browser (called when its session closes). */
  disposePane(paneId: string): void {
    const pb = this.panes.get(paneId)
    if (!pb) return
    for (const t of pb.tabs) this.destroyView(t)
    this.panes.delete(paneId)
    if (this.foreground === paneId) this.foreground = null
  }

  // ---- control surface used by the RPC endpoint ---------------------------

  /** Read the visible text of a tab (defaults to the pane's active tab). */
  async readText(paneId: string, tabId: string | null): Promise<string> {
    const tab = this.resolveTab(paneId, tabId)
    if (!tab) throw new Error('no such tab')
    const text = await this.ensureView(paneId, tab).webContents.executeJavaScript(
      'document.body ? document.body.innerText : ""'
    )
    return String(text ?? '')
  }

  /**
   * Click an element (by selector or visible text) or a viewport point. Uses a
   * REAL mouse click via CDP when the tab is on screen and the element isn't
   * covered — custom widgets that open on mousedown/pointerdown need that;
   * otherwise falls back to dispatching the full pointer/mouse event sequence.
   */
  async click(paneId: string, tabId: string | null, target: BrowserTarget): Promise<string> {
    const { tab, wc } = this.agentTab(paneId, tabId)
    const coords = target.x !== undefined && target.y !== undefined
    const loc: Located | null = coords
      ? null
      : await wc.executeJavaScript(locateScript(target))
    if (!coords && !loc) throw new Error(`no element matched ${describeTarget(target)}`)
    const x = coords ? Number(target.x) : loc!.x
    const y = coords ? Number(target.y) : loc!.y
    const desc = coords ? `(${Math.round(x)}, ${Math.round(y)})` : loc!.desc
    try {
      const onScreen = this.isOnScreen(paneId, tab)
      const real = onScreen && (coords || (loc!.w > 0 && loc!.onTop))
      if (real && (await this.mouseClick(wc, x, y))) return `Clicked ${desc}`
      if (coords) {
        throw new Error("can't click coordinates: this tab isn't on screen (use selector/text)")
      }
      await wc.executeJavaScript(DOM_CLICK)
      const why = !onScreen
        ? 'tab not on screen'
        : !loc!.onTop
          ? 'element is covered by another element'
          : 'real input unavailable'
      return `Clicked ${desc} (via DOM events — ${why})`
    } finally {
      this.focusHost() // clicking can shift OS focus into the page; hand it back
    }
  }

  /**
   * Type into an element (selector/text) or, with no target, whatever has focus
   * (e.g. a dropdown's search box after clicking it). Text goes in as real input
   * (CDP insertText → beforeinput/input, which React-controlled fields accept);
   * `clear` replaces the current value, `submit` presses Enter after. A native
   * <select> picks the option whose text or value matches instead.
   */
  async type(
    paneId: string,
    tabId: string | null,
    target: BrowserTarget,
    text: string,
    opts: { clear?: boolean; submit?: boolean } = {}
  ): Promise<string> {
    const { tab, wc } = this.agentTab(paneId, tabId)
    const clear = opts.clear !== false
    try {
      let desc = 'the focused element'
      if (target.selector || target.text) {
        const loc: Located | null = await wc.executeJavaScript(locateScript(target))
        if (!loc) throw new Error(`no element matched ${describeTarget(target)}`)
        desc = loc.desc
      } else {
        const ok = await wc.executeJavaScript(`(() => {
          const el = document.activeElement
          if (!el || el === document.body) return false
          window.__cockpitTarget = el; return true })()`)
        if (!ok) throw new Error('nothing is focused — pass a selector or text to type into')
      }
      const prep = await wc.executeJavaScript(`(() => {
        const el = window.__cockpitTarget, want = ${JSON.stringify(text)}
        if (el instanceof HTMLSelectElement) {
          const norm = (s) => String(s).trim().toLowerCase()
          const opt = [...el.options].find((o) => norm(o.text) === norm(want) || o.value === want)
            || [...el.options].find((o) => norm(o.text).includes(norm(want)))
          if (!opt) return { kind: 'select', chosen: null }
          el.value = opt.value
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
          return { kind: 'select', chosen: opt.text }
        }
        el.focus()
        if (${clear}) {
          if (typeof el.select === 'function') el.select()
          else if (el.isContentEditable) {
            const r = document.createRange(); r.selectNodeContents(el)
            const s = getSelection(); s.removeAllRanges(); s.addRange(r)
          }
        }
        return { kind: 'text' }
      })()`)
      if (prep.kind === 'select') {
        if (!prep.chosen) throw new Error(`no option matching "${text}" in ${desc}`)
        return `Selected "${prep.chosen}" in ${desc}`
      }
      if (!(await this.cdp(wc, 'Input.insertText', { text }))) {
        // No CDP: execCommand still produces a trusted-looking input event.
        await wc.executeJavaScript(`document.execCommand('insertText', false, ${JSON.stringify(text)})`)
      }
      if (opts.submit) await this.pressKey(paneId, tab.id, 'Enter')
      return `Typed into ${desc}${opts.submit ? ' and pressed Enter' : ''}`
    } finally {
      this.focusHost() // el.focus() pulled OS focus into the page; hand it back
    }
  }

  /**
   * Press a key (named — Enter, Tab, Escape, ArrowDown, … — or a single
   * character) with optional modifiers, as real keyboard input to the focused
   * element.
   */
  async pressKey(
    paneId: string,
    tabId: string | null,
    key: string,
    modifiers: string[] = []
  ): Promise<string> {
    const { wc } = this.agentTab(paneId, tabId)
    const named = NAMED_KEYS[key] ?? NAMED_KEYS[key[0]?.toUpperCase() + key.slice(1)]
    if (!named && [...key].length !== 1) {
      const known = Object.keys(NAMED_KEYS).join(', ')
      throw new Error(`unknown key "${key}" — use one of ${known} or a single character`)
    }
    let mods = 0
    for (const m of modifiers) mods |= MODIFIER_BITS[m] ?? 0
    const ch = named ? undefined : key
    const upper = ch?.toUpperCase()
    const base = named
      ? { key: key === 'Space' ? ' ' : key, code: named.code, windowsVirtualKeyCode: named.vk }
      : {
          key: ch!,
          code: /[a-z]/i.test(ch!) ? `Key${upper}` : /\d/.test(ch!) ? `Digit${ch}` : '',
          windowsVirtualKeyCode: /[a-z0-9]/i.test(ch!) ? upper!.charCodeAt(0) : 0
        }
    // Text only without Ctrl/Alt/Meta — with them it's a shortcut, not typing.
    const txt = mods & 7 ? undefined : (named?.text ?? ch)
    try {
      const down = await this.cdp(wc, 'Input.dispatchKeyEvent', {
        type: txt ? 'keyDown' : 'rawKeyDown',
        modifiers: mods,
        ...base,
        ...(txt ? { text: txt, unmodifiedText: txt } : {})
      })
      if (!down) throw new Error('could not send keyboard input to this tab')
      await this.cdp(wc, 'Input.dispatchKeyEvent', { type: 'keyUp', modifiers: mods, ...base })
      return `Pressed ${[...modifiers, key].join('+')}`
    } finally {
      this.focusHost()
    }
  }

  /**
   * Scroll the page (or the element under `target`) by dx/dy CSS px — a real
   * mouse-wheel event when the tab is on screen (so inner scroll containers
   * scroll naturally), else scrollBy on the element/document.
   */
  async scroll(
    paneId: string,
    tabId: string | null,
    target: BrowserTarget,
    dx: number,
    dy: number
  ): Promise<string> {
    const { tab, wc } = this.agentTab(paneId, tabId)
    let x: number, y: number
    if (target.selector || target.text) {
      const loc: Located | null = await wc.executeJavaScript(locateScript(target))
      if (!loc) throw new Error(`no element matched ${describeTarget(target)}`)
      ;({ x, y } = loc)
    } else {
      ;[x, y] = await wc.executeJavaScript('[innerWidth / 2, innerHeight / 2]')
      await wc.executeJavaScript('window.__cockpitTarget = null')
    }
    const wheeled =
      this.isOnScreen(paneId, tab) &&
      (await this.cdp(wc, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy
      }))
    if (!wheeled) {
      await wc.executeJavaScript(`(() => {
        let el = window.__cockpitTarget
        const scrollable = (e) => e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth
        while (el && !scrollable(el)) el = el.parentElement
        ;(el || document.scrollingElement).scrollBy(${dx}, ${dy}) })()`)
    }
    await new Promise((r) => setTimeout(r, 150)) // let smooth scrolling settle
    const pos = await wc.executeJavaScript('[Math.round(scrollX), Math.round(scrollY)]')
    return `Scrolled by (${dx}, ${dy}); page scroll is now (${pos[0]}, ${pos[1]})`
  }

  /**
   * Wait until a selector / text appears (or, with `gone`, disappears); with no
   * target, until the tab finishes loading. Polls the page, so SPAs that render
   * after load are covered. Errors on timeout with a peek at the page text.
   */
  async waitFor(
    paneId: string,
    tabId: string | null,
    target: BrowserTarget,
    gone: boolean,
    timeoutMs: number
  ): Promise<string> {
    const { tab, wc } = this.agentTab(paneId, tabId)
    const start = Date.now()
    const check = target.selector
      ? `(() => { const e = document.querySelector(${JSON.stringify(target.selector)});
          return !!e && e.getClientRects().length > 0 })()`
      : target.text
        ? `(document.body?.innerText || '').toLowerCase()
            .includes(${JSON.stringify(target.text.toLowerCase())})`
        : `document.readyState === 'complete'`
    for (;;) {
      let hit = false
      try {
        hit = !!(await wc.executeJavaScript(check))
        if (!target.selector && !target.text) hit = hit && !tab.loading
      } catch {
        /* mid-navigation — the context is being replaced; poll again */
      }
      if (hit !== gone) {
        const what = target.selector || target.text ? describeTarget(target) : 'page load'
        return `${gone ? 'Gone' : 'Found'}: ${what} after ${Date.now() - start}ms`
      }
      if (Date.now() - start >= timeoutMs) {
        const peek = String(
          await wc.executeJavaScript('(document.body?.innerText || "").slice(0, 400)').catch(() => '')
        )
        throw new Error(
          `timed out after ${timeoutMs}ms waiting for ${describeTarget(target) || 'page load'}` +
            `${gone ? ' to disappear' : ''}. Page text now: ${peek.replace(/\s+/g, ' ')}`
        )
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  }

  /** Run JavaScript in the page; returns the (awaited) result as JSON text. */
  async evaluate(paneId: string, tabId: string | null, expression: string): Promise<string> {
    const { wc } = this.agentTab(paneId, tabId)
    const out = await withTimeout(wc.executeJavaScript(expression, true), 15_000)
    if (out === TIMED_OUT) throw new Error('script did not finish within 15s')
    if (out === undefined) return 'undefined'
    let json: string
    try {
      json = JSON.stringify(out, null, 2) ?? String(out)
    } catch {
      json = String(out)
    }
    return json.length > 20_000 ? json.slice(0, 20_000) + '\n…(truncated)' : json
  }

  /**
   * PNG screenshot of a tab as a base64 string. Only a tab that is on screen
   * can be captured: Electron neither paints nor resizes a hidden view, so a
   * capture of one comes back empty — or, if it has never been shown, never
   * settles at all. Bound it and explain rather than hang the agent's tool call.
   */
  async screenshot(paneId: string, tabId: string | null): Promise<string> {
    const tab = this.resolveTab(paneId, tabId)
    if (!tab) throw new Error('no such tab')
    let timer: NodeJS.Timeout | undefined
    const img = await Promise.race([
      this.ensureView(paneId, tab).webContents.capturePage(),
      new Promise<null>((r) => (timer = setTimeout(() => r(null), CAPTURE_TIMEOUT_MS)))
    ]).finally(() => clearTimeout(timer))
    if (!img || img.isEmpty()) {
      throw new Error(
        "this tab isn't on screen (its session's browser panel is hidden, or another tab " +
          "is active), so it isn't painted and can't be screenshotted. Use browser_read_text, " +
          "or ask the user to show this session's browser panel."
      )
    }
    // Capture is in device pixels (2× on Retina); scale to the view's CSS px so
    // screenshot coordinates can be fed straight back to browser_click {x, y}.
    const cssWidth = tab.view?.getBounds().width ?? 0
    const out = cssWidth > 0 && img.getSize().width > cssWidth ? img.resize({ width: cssWidth }) : img
    return out.toPNG().toString('base64')
  }

  /**
   * Return OS keyboard focus to the host window (the renderer that hosts the
   * terminals) after agent-driven browser activity, and nudge the renderer to
   * re-focus the active terminal — so background browsing never steals the
   * keystrokes you're typing into a session.
   */
  focusHost(): void {
    if (!this.win) return
    this.win.webContents.focus()
    this.win.webContents.send('terminal:refocus')
  }

  // ---- internals ----------------------------------------------------------

  private ensure(paneId: string): PaneBrowser {
    let pb = this.panes.get(paneId)
    if (!pb) this.panes.set(paneId, (pb = { tabs: [], activeTabId: null, bounds: null }))
    return pb
  }

  /** Resolve the target tab for an agent action (reviving it if discarded). */
  private agentTab(paneId: string, tabId: string | null): { tab: Tab; wc: WebContents } {
    const tab = this.resolveTab(paneId, tabId)
    if (!tab) throw new Error('no such tab')
    return { tab, wc: this.ensureView(paneId, tab).webContents }
  }

  /** Is this tab the one actually painted on screen right now? */
  private isOnScreen(paneId: string, tab: Tab): boolean {
    const pb = this.panes.get(paneId)
    return (
      !this.suppressed && this.foreground === paneId && pb?.activeTabId === tab.id && !!pb.bounds
    )
  }

  /**
   * Send one CDP command, attaching the debugger on first use. Returns false
   * (instead of throwing/hanging) if CDP is unavailable — e.g. DevTools already
   * attached — or the command doesn't settle, so callers can fall back.
   */
  private async cdp(wc: WebContents, method: string, params?: object): Promise<boolean> {
    try {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
      const r = await withTimeout(wc.debugger.sendCommand(method, params), INPUT_TIMEOUT_MS)
      return r !== TIMED_OUT
    } catch {
      return false
    }
  }

  /** A real left click at viewport (x, y): move, press, release. */
  private async mouseClick(wc: WebContents, x: number, y: number): Promise<boolean> {
    if (!(await this.cdp(wc, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }))) return false
    const btn = { x, y, button: 'left', clickCount: 1 }
    if (!(await this.cdp(wc, 'Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...btn }))) {
      return false
    }
    return this.cdp(wc, 'Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...btn })
  }

  private resolveTab(paneId: string, tabId: string | null): Tab | undefined {
    const pb = this.panes.get(paneId)
    if (!pb) return undefined
    const id = tabId ?? pb.activeTabId
    return pb.tabs.find((t) => t.id === id)
  }

  private async safeLoad(tab: Tab, url: string): Promise<void> {
    try {
      if (!tab.view) return
      await tab.view.webContents.loadURL(url)
    } catch {
      /* navigation aborted/failed — did-stop-loading still syncs final state */
    }
  }

  private destroyView(tab: Tab): void {
    try {
      if (!tab.view) return
      if (this.win) this.win.contentView.removeChildView(tab.view)
      // WebContentsView's contents are torn down when GC'd; close to be prompt.
      ;(tab.view.webContents as unknown as { close?: () => void }).close?.()
    } catch {
      /* already gone */
    }
  }

  /** Show only the foreground pane's active tab, positioned at its bounds; hide all else. */
  private relayout(): void {
    if (!this.win) return
    const fg = this.foreground ? this.panes.get(this.foreground) : null
    for (const [paneId, pb] of this.panes) {
      const isForeground = !this.suppressed && paneId === this.foreground && !!fg?.bounds
      for (const tab of pb.tabs) {
        const show = isForeground && tab.id === pb.activeTabId
        if (!tab.view) continue
        if (show) tab.lastShown = Date.now()
        tab.view.setVisible(show)
        if (show && fg?.bounds) {
          // The renderer measures in CSS px, but a WebContentsView is placed in
          // window DIPs — they differ by the window's page zoom (⌘− / ⌘=), which
          // otherwise shrinks/shifts the view off the panel. Applied here so it's
          // always the current zoom (a zoom change also fires the renderer's
          // `resize`, which re-reports bounds and lands back here).
          const z = this.win.webContents.getZoomFactor()
          const b = fg.bounds
          tab.view.setBounds({
            x: Math.round(b.x * z),
            y: Math.round(b.y * z),
            width: Math.max(0, Math.round(b.width * z)),
            height: Math.max(0, Math.round(b.height * z))
          })
        }
      }
    }
  }

  private toPublic(pb: PaneBrowser, t: Tab): BrowserTab {
    let canGoBack = false
    try {
      canGoBack = !!t.view && t.view.webContents.navigationHistory.canGoBack()
    } catch {
      /* view destroyed mid-teardown */
    }
    return {
      id: t.id,
      title: t.title,
      url: t.url,
      loading: t.loading,
      active: pb.activeTabId === t.id,
      canGoBack,
      discarded: !t.view
    }
  }

  private emitTabs(paneId: string): void {
    this.emit('tabs', paneId, this.listTabs(paneId))
  }
}

function describeTarget(t: BrowserTarget): string {
  if (t.selector) return t.selector
  if (t.text) return `text "${t.text}"`
  return ''
}
