/**
 * Smoke test for the embedded browser's agent input (src/main/browser.ts):
 *   npx electron scripts/browser-input-smoke.cjs
 * Drives a real React page modelled on what broke on Apple's developer portal —
 * a custom dropdown that opens on mousedown (ignores a bare el.click()), a
 * React-controlled input (ignores el.value = …), content that renders seconds
 * after load, a native <select> — through click / type / press_key / scroll /
 * wait_for / eval, both on screen (real CDP input) and in a hidden pane (DOM
 * event fallback). Prints "SMOKE_RESULT: PASS" on success.
 */
const { app, BrowserWindow } = require('electron')
const path = require('path')
const fs = require('fs')
const esbuild = require('esbuild')
const os = require('os')
const { pathToFileURL } = require('url')

const ROOT = path.join(__dirname, '..')
const PAGE_JSX = `
import React, { useState, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
const OPTIONS = ['Backyard Blueprints', 'Trailhead (com.failurite.trailhead)', 'Other App']
function Dropdown() {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [val, setVal] = useState('')
  const [hi, setHi] = useState(0)
  const opts = OPTIONS.filter((o) => o.toLowerCase().includes(q.toLowerCase()))
  const choose = (o) => { setVal(o); setOpen(false); setQ('') }
  return (
    <div>
      {/* Like react-select: opens on mousedown and cancels it, so el.click() does nothing. */}
      <div id="control" style={{ border: '1px solid', width: 300, height: 30 }}
        onMouseDown={(e) => { e.preventDefault(); setOpen((o) => !o) }}>{val || 'Select...'}</div>
      {open && (
        <div>
          <input id="search" autoFocus value={q} onChange={(e) => { setQ(e.target.value); setHi(0) }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(h + 1, opts.length - 1)) }
              if (e.key === 'Enter') choose(opts[hi])
            }} />
          {opts.map((o) => <div key={o} className="opt" onClick={() => choose(o)}>{o}</div>)}
        </div>
      )}
      <div id="chosen">{val}</div>
    </div>
  )
}
function App() {
  const [name, setName] = useState('')
  const [ready, setReady] = useState(false)
  useEffect(() => { const t = setTimeout(() => setReady(true), 2000); return () => clearTimeout(t) }, [])
  return (
    <div>
      {ready ? <h2>Capabilities loaded</h2> : <div id="spinner">Loading…</div>}
      <Dropdown />
      <input id="name" placeholder="Description" value={name} onChange={(e) => setName(e.target.value)} />
      <div id="nameOut">{name}</div>
      <select id="type"><option value="dev">Development</option><option value="store">App Store Connect</option></select>
      <div style={{ height: 3000 }} />
    </div>
  )
}
document.title = 'input-smoke'
createRoot(document.getElementById('root')).render(<App />)
`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const check = (name, ok, detail = '') => {
  results.push(ok)
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
}

app.whenReady().then(async () => {
  let pass = false
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-input-smoke-'))
    const mgrFile = path.join(tmp, 'browser.mjs')
    await esbuild.build({
      entryPoints: [path.join(ROOT, 'src', 'main', 'browser.ts')],
      bundle: true, platform: 'node', format: 'esm', external: ['electron'],
      outfile: mgrFile, logLevel: 'silent'
    })
    const page = await esbuild.build({
      stdin: { contents: PAGE_JSX, loader: 'jsx', resolveDir: ROOT },
      bundle: true, format: 'iife', write: false, minify: true, jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent'
    })
    const htmlFile = path.join(tmp, 'page.html')
    fs.writeFileSync(htmlFile, `<!doctype html><body style="margin:0"><div id="root"></div><script>${page.outputFiles[0].text}</script></body>`)
    const URL_ = pathToFileURL(htmlFile).href

    const { BrowserManager } = await import(pathToFileURL(mgrFile).href)
    const win = new BrowserWindow({ show: true, width: 900, height: 600 })
    const mgr = new BrowserManager()
    mgr.setWindow(win)
    const js = (pane, expr) => mgr.evaluate(pane, null, expr).then(JSON.parse)

    // ---- on screen: real CDP input --------------------------------------
    mgr.setBounds('fg', { x: 0, y: 0, width: 800, height: 500 })
    mgr.setVisible('fg', true)
    await mgr.openTab('fg', URL_, true)
    await mgr.waitFor('fg', null, {}, false, 10000)

    let m = await mgr.waitFor('fg', null, { text: 'Capabilities loaded' }, false, 10000)
    check('wait_for text that renders after 2s', /Found/.test(m), m)
    m = await mgr.waitFor('fg', null, { selector: '#spinner' }, true, 5000)
    check('wait_for spinner gone', /Gone/.test(m), m)
    let timedOut = ''
    await mgr.waitFor('fg', null, { text: 'never appears' }, false, 600).catch((e) => (timedOut = e.message))
    check('wait_for times out with page peek', /timed out.*Capabilities loaded/.test(timedOut))

    // Keyboard path: open, ArrowDown ×2, Enter.
    m = await mgr.click('fg', null, { selector: '#control' })
    check('real click opens mousedown-only dropdown', !/DOM events/.test(m) && (await js('fg', '!!document.querySelector("#search")')), m)
    await mgr.pressKey('fg', null, 'ArrowDown')
    await mgr.pressKey('fg', null, 'ArrowDown')
    await mgr.pressKey('fg', null, 'Enter')
    check('press_key ArrowDown/Enter selects', (await js('fg', 'document.querySelector("#chosen").textContent')) === 'Other App')

    // Mouse + type-into-focused path: open, type a filter, click option by text.
    await mgr.click('fg', null, { selector: '#control' })
    await mgr.type('fg', null, {}, 'trail')
    check('type into focused dropdown search (React)', (await js('fg', 'document.querySelectorAll(".opt").length')) === 1)
    m = await mgr.click('fg', null, { text: 'Trailhead (com.failurite.trailhead)' })
    check('click option by text', (await js('fg', 'document.querySelector("#chosen").textContent')) === 'Trailhead (com.failurite.trailhead)', m)

    await mgr.type('fg', null, { selector: '#name' }, 'Trail')
    await mgr.type('fg', null, { selector: '#name' }, 'Trailhead')
    check('type into React-controlled input (clear+replace)', (await js('fg', 'document.querySelector("#nameOut").textContent')) === 'Trailhead')
    await mgr.type('fg', null, { selector: '#name' }, ' App', { clear: false })
    check('type append (clear: false)', (await js('fg', 'document.querySelector("#nameOut").textContent')) === 'Trailhead App')

    m = await mgr.type('fg', null, { selector: '#type' }, 'App Store Connect')
    check('native <select> by option text', (await js('fg', 'document.querySelector("#type").value')) === 'store', m)

    m = await mgr.scroll('fg', null, {}, 0, 700)
    check('scroll', (await js('fg', 'scrollY')) > 0, m)
    check('eval returns JSON', (await mgr.evaluate('fg', null, 'document.title')) === '"input-smoke"')

    const png = Buffer.from(await mgr.screenshot('fg', null), 'base64')
    check('screenshot is in CSS px', png.readUInt32BE(16) === 800, `width ${png.readUInt32BE(16)}`)

    // ---- hidden pane: DOM-event fallback --------------------------------
    await mgr.openTab('bg', URL_, true)
    await mgr.waitFor('bg', null, { selector: '#control' }, false, 10000)
    m = await mgr.click('bg', null, { selector: '#control' })
    check('hidden tab: click falls back to DOM events and opens dropdown', /DOM events/.test(m) && (await js('bg', '!!document.querySelector("#search")')), m)
    m = await mgr.click('bg', null, { text: 'Backyard Blueprints' })
    check('hidden tab: click option by text', (await js('bg', 'document.querySelector("#chosen").textContent')) === 'Backyard Blueprints', m)
    await mgr.type('bg', null, { selector: '#name' }, 'Hidden')
    check('hidden tab: type into React input', (await js('bg', 'document.querySelector("#nameOut").textContent')) === 'Hidden')

    pass = results.every(Boolean)
  } catch (e) {
    console.error('smoke error:', e)
  }
  console.log('SMOKE_RESULT:', pass ? 'PASS' : 'FAIL')
  app.exit(pass ? 0 : 1)
})
