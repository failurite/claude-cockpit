#!/usr/bin/env node
// Cockpit's embedded-browser MCP server. Claude (a normal session) spawns this
// as a stdio MCP server; it forwards each tool call to the app's browser RPC
// endpoint, tagged with this pane's id (inherited via env), so the call drives
// THIS session's embedded WebContentsView tabs. Dependency-free + fast, like
// hooks/emit.mjs.
//
// Transport: MCP stdio = newline-delimited JSON-RPC 2.0 (one JSON object/line).
import http from 'node:http'
import readline from 'node:readline'

const PANE_ID = process.env.CLAUDE_COCKPIT_PANE_ID || null
const PORT = Number(process.env.CLAUDE_COCKPIT_BROWSER_PORT || 0)

/** POST a command to the app's browser RPC endpoint; resolves with its result. */
function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ paneId: PANE_ID, method, params })
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: '/',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c) => (body += c))
        res.on('end', () => {
          try {
            const json = JSON.parse(body)
            json.ok ? resolve(json.result) : reject(new Error(json.error || 'rpc error'))
          } catch (e) {
            reject(e)
          }
        })
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

// ---- tool catalog -----------------------------------------------------------
const TOOLS = [
  {
    name: 'browser_open_tab',
    description:
      "Open a URL in THIS session's embedded, in-app browser (a new tab, made active). " +
      'Use this for web browsing instead of an external/system browser — never shell out ' +
      'to `open`/`xdg-open`/`start`.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'URL to open (default about:blank)' } }
    }
  },
  {
    name: 'browser_navigate',
    description:
      "Navigate a tab (defaults to the active tab) to a URL in this session's embedded, " +
      'in-app browser. Prefer this over opening an external/system browser.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        tabId: { type: 'string', description: 'Target tab id; omit for the active tab' }
      },
      required: ['url']
    }
  },
  {
    name: 'browser_list_tabs',
    description: "List the tabs open in this session's embedded browser.",
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'browser_close_tab',
    description: 'Close a tab by id.',
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } }, required: ['tabId'] }
  },
  {
    name: 'browser_click',
    description:
      'Click in a tab (defaults to the active tab) with a REAL mouse click — works on custom ' +
      'dropdowns, menus and option cards that ignore scripted clicks. Target ONE of: ' +
      '`selector` (CSS), `text` (the visible text / aria-label of the element, exact match ' +
      'preferred — e.g. "Continue", an option in an open dropdown), or `x`+`y` (viewport ' +
      'coordinates, same space as browser_screenshot\'s image). The element is scrolled into view first.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string' },
        text: { type: 'string', description: 'Visible text of the element to click' },
        x: { type: 'number' },
        y: { type: 'number' },
        tabId: { type: 'string' }
      }
    }
  },
  {
    name: 'browser_type',
    description:
      'Type text as real keyboard input (React/Vue-controlled fields accept it). Target the field ' +
      'by `selector` or `target_text` (its visible label/placeholder text), or omit both to type ' +
      'into whatever is focused — e.g. the search box of a dropdown you just clicked open. ' +
      'Replaces the current value unless `clear` is false; `submit: true` presses Enter after. ' +
      'On a native <select>, picks the option whose text or value matches `text`.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type' },
        selector: { type: 'string' },
        target_text: { type: 'string', description: 'Visible text identifying the field' },
        clear: { type: 'boolean', description: 'Replace the existing value (default true)' },
        submit: { type: 'boolean', description: 'Press Enter after typing' },
        tabId: { type: 'string' }
      },
      required: ['text']
    }
  },
  {
    name: 'browser_press_key',
    description:
      'Press a key in the focused element: Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/' +
      'Left/Right, Home, End, PageUp, PageDown, Space, or a single character. Optional ' +
      '`modifiers`: Shift, Control, Alt, Meta. Use it to drive dropdowns (ArrowDown + Enter), ' +
      'close dialogs (Escape) or move focus (Tab).',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string' } },
        tabId: { type: 'string' }
      },
      required: ['key']
    }
  },
  {
    name: 'browser_scroll',
    description:
      'Scroll the page — or the scrollable area under `selector`/`text` — by `dy` (default 600) ' +
      'and `dx` CSS px. Negative values scroll up/left.',
    inputSchema: {
      type: 'object',
      properties: {
        dy: { type: 'number' },
        dx: { type: 'number' },
        selector: { type: 'string' },
        text: { type: 'string' },
        tabId: { type: 'string' }
      }
    }
  },
  {
    name: 'browser_wait_for',
    description:
      'Wait until an element (`selector`) or text (`text`) appears on the page — or disappears, ' +
      'with `gone: true` (e.g. a loading spinner). With neither, waits for the page to finish ' +
      'loading. Use this instead of re-reading in a loop: slow single-page apps can take 10–30s ' +
      'to render a step. Default timeout 15000 ms.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string' },
        text: { type: 'string' },
        gone: { type: 'boolean' },
        timeoutMs: { type: 'number' },
        tabId: { type: 'string' }
      }
    }
  },
  {
    name: 'browser_eval',
    description:
      'Run JavaScript in the page and return the result as JSON (promises are awaited). For ' +
      'inspecting the DOM or state the other tools can\'t reach — prefer click/type for interaction.',
    inputSchema: {
      type: 'object',
      properties: { expression: { type: 'string' }, tabId: { type: 'string' } },
      required: ['expression']
    }
  },
  {
    name: 'browser_read_text',
    description: 'Return the visible text of a tab (defaults to the active tab).',
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } }
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture a PNG screenshot of a tab (defaults to the active tab), in CSS px — coordinates ' +
      'in it can be passed to browser_click {x, y}. Only works while the tab is on screen.',
    inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } }
  }
]

/** Run a tool call and shape it into MCP `content` blocks. */
async function callTool(name, args) {
  const a = args || {}
  switch (name) {
    case 'browser_open_tab': {
      const tab = await rpc('open_tab', { url: a.url })
      return text(`Opened tab ${tab.id} → ${tab.url}`)
    }
    case 'browser_navigate': {
      const tabs = await rpc('navigate', { url: a.url, tabId: a.tabId })
      return text(`Navigated to ${a.url}. Tabs: ${JSON.stringify(tabs)}`)
    }
    case 'browser_list_tabs':
      return text(JSON.stringify(await rpc('list_tabs', {}), null, 2))
    case 'browser_close_tab': {
      const tabs = await rpc('close_tab', { tabId: a.tabId })
      return text(`Closed ${a.tabId}. Remaining: ${JSON.stringify(tabs)}`)
    }
    case 'browser_click':
    case 'browser_type':
    case 'browser_press_key':
    case 'browser_scroll':
    case 'browser_wait_for':
    case 'browser_eval': {
      const { message } = await rpc(name.slice('browser_'.length), a)
      return text(message)
    }
    case 'browser_read_text': {
      const { text: t } = await rpc('read_text', { tabId: a.tabId })
      return text(t || '(empty)')
    }
    case 'browser_screenshot': {
      const { pngBase64 } = await rpc('screenshot', { tabId: a.tabId })
      return { content: [{ type: 'image', data: pngBase64, mimeType: 'image/png' }] }
    }
    default:
      throw new Error(`unknown tool: ${name}`)
  }
}

const text = (t) => ({ content: [{ type: 'text', text: String(t) }] })

// ---- JSON-RPC plumbing ------------------------------------------------------
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32000, message } })

async function handle(msg) {
  const { id, method, params } = msg
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'cockpit-browser', version: '0.1.0' }
      })
    case 'tools/list':
      return reply(id, { tools: TOOLS })
    case 'tools/call':
      try {
        if (!PANE_ID || !PORT) throw new Error('cockpit browser not available (missing pane id/port)')
        return reply(id, await callTool(params?.name, params?.arguments))
      } catch (e) {
        // Tool errors are reported in-band so the model can react, not as protocol errors.
        return reply(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true })
      }
    case 'ping':
      return reply(id, {})
    default:
      // Notifications (no id) need no response; unknown requests get a soft error.
      if (id !== undefined) fail(id, `unknown method: ${method}`)
  }
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const s = line.trim()
  if (!s) return
  let msg
  try {
    msg = JSON.parse(s)
  } catch {
    return
  }
  Promise.resolve(handle(msg)).catch(() => {})
})
