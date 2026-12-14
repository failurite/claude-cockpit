#!/usr/bin/env node
// Claude Code hook handler installed by claude-cockpit.
// Reads the hook event JSON on stdin, tags it with this pty's pane id (inherited
// via env), and POSTs it to the running app's local ingest server. Always exits 0
// fast so it never blocks or delays a Claude session.
import http from 'node:http'

const TIMEOUT_MS = 1500
const done = () => process.exit(0)
setTimeout(done, TIMEOUT_MS).unref?.()

// How the user changes a session's browser. `/chrome` can't do it: Cockpit owns
// the launch flags (an embedded session starts with `--no-chrome`).
const SWITCH_HINT =
  "If the user wants their real Chrome instead (Claude in Chrome — their own logins, or a " +
  "site the embedded browser can't handle), `/chrome` and `claude --chrome` won't work here: " +
  'Cockpit sets the launch flags. Tell them to right-click this session in the Cockpit ' +
  'sidebar → "Use external Chrome"; it restarts the session with the conversation resumed.'

// On SessionStart in a Cockpit session, inject context so Claude browses via the
// embedded in-app browser (the cockpit-browser MCP `browser_*` tools) instead of
// popping an external/system browser. Claude Code consumes a SessionStart hook's
// stdout as context (JSON `additionalContext` form) — so we ONLY write for this
// one case and stay silent for every other event, to never inject stray text.
const BROWSER_NOTE =
  'This session runs inside Claude Cockpit, which gives it an embedded, in-app web ' +
  'browser via the `cockpit-browser` MCP tools (all named `browser_*`: browser_open_tab, ' +
  'browser_navigate, browser_read_text, browser_screenshot, browser_click, browser_type, ' +
  'browser_press_key, browser_scroll, browser_wait_for, browser_eval, browser_list_tabs, ' +
  'browser_close_tab). Clicks and typing are real input, so custom dropdowns and app-style ' +
  'forms work; use browser_wait_for when a page is slow to render rather than assuming it ' +
  'is stuck. Use these tools for ALL web browsing — opening ' +
  'pages, navigating, reading page content, screenshots, clicking, and filling web forms — ' +
  "so it stays visible in the user's Cockpit pane. Never open a URL in an external or system " +
  'browser: do not shell out to `open`, `xdg-open`, or `start`, and do not use a ' +
  'Claude-in-Chrome connector. If no `browser_*` tools are available in this session, browsing ' +
  "isn't enabled here — ask the user instead of opening an external browser. " +
  SWITCH_HINT

const EXTERNAL_NOTE =
  'This session runs inside Claude Cockpit with the user\'s real Chrome browser (Claude in ' +
  "Chrome) enabled — use those browser tools for web browsing. Cockpit's embedded browser " +
  "isn't enabled in this session; the user can switch back by right-clicking the session in " +
  'the Cockpit sidebar → "Use embedded browser".'

/** The SessionStart context for this session's browser mode (CLAUDE_COCKPIT_BROWSER). */
function browserNote() {
  // Unset = a session launched before the variable existed; those were embedded.
  return process.env.CLAUDE_COCKPIT_BROWSER === 'external' ? EXTERNAL_NOTE : BROWSER_NOTE
}

/** Emit the embedded-browser context on SessionStart (Cockpit sessions only), then continue. */
function emitContext(evt, next) {
  if (evt.hook_event_name === 'SessionStart' && process.env.CLAUDE_COCKPIT === '1') {
    const out = JSON.stringify({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: browserNote() }
    })
    // Wait for the write to flush before we might process.exit().
    process.stdout.write(out, next)
  } else {
    next()
  }
}

let body = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => (body += c))
process.stdin.on('end', () => {
  let evt = {}
  try {
    evt = JSON.parse(body || '{}')
  } catch {
    evt = {}
  }

  emitContext(evt, () => postEvent(evt))
})

function postEvent(evt) {
  const port = process.env.CLAUDE_COCKPIT_INGEST_PORT
  if (!port) return done()
  evt.cockpit_pane_id = process.env.CLAUDE_COCKPIT_PANE_ID || null

  const payload = JSON.stringify(evt)
  const req = http.request(
    {
      host: '127.0.0.1',
      port: Number(port),
      path: '/',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload)
      }
    },
    (res) => {
      res.resume()
      res.on('end', done)
    }
  )
  req.on('error', done)
  req.write(payload)
  req.end()
}
