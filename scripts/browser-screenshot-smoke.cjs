/**
 * Smoke test for embedded-browser screenshots (src/main/browser.ts).
 *   npx electron scripts/browser-screenshot-smoke.cjs
 * Verifies a screenshot of a tab that isn't being painted (its pane was never
 * on screen) fails fast with a clear error instead of hanging forever, while
 * the on-screen tab still captures.
 * Prints "SMOKE_RESULT: PASS" on success. Requires `npm run build` first.
 */
const { app, BrowserWindow } = require('electron')
const path = require('path')
const esbuild = require('esbuild')
const os = require('os')
const { pathToFileURL } = require('url')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

app.whenReady().then(async () => {
  let pass = false
  try {
    const outfile = path.join(os.tmpdir(), 'cockpit-browser-screenshot-smoke.mjs')
    await esbuild.build({
      entryPoints: [path.join(__dirname, '..', 'src', 'main', 'browser.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      external: ['electron'],
      outfile,
      logLevel: 'silent'
    })
    const { BrowserManager } = await import(pathToFileURL(outfile).href)

    const win = new BrowserWindow({ show: true, width: 900, height: 600 })
    const mgr = new BrowserManager()
    mgr.setWindow(win)

    // Pane "fg" is on screen.
    mgr.setBounds('fg', { x: 0, y: 0, width: 800, height: 500 })
    mgr.setVisible('fg', true)
    const fgTab = await mgr.openTab('fg', 'data:text/html,<body>FG</body>', true)
    await sleep(500)

    // A pane that was never on screen: its tab has never painted.
    const bgTab = await mgr.openTab('bg', 'data:text/html,<body>BG</body>', true)
    await sleep(500)
    const t0 = Date.now()
    let hiddenShotError = ''
    try {
      await mgr.screenshot('bg', bgTab.id)
    } catch (e) {
      hiddenShotError = e.message
    }
    const hiddenShotMs = Date.now() - t0
    const visibleShot = await mgr.screenshot('fg', fgTab.id)

    console.log(
      `hidden screenshot -> error in ${hiddenShotMs}ms: ${!!hiddenShotError} |`,
      `visible screenshot bytes: ${visibleShot.length}`
    )
    pass =
      /isn't on screen/.test(hiddenShotError) &&
      hiddenShotMs < 7000 &&
      visibleShot.length > 100
  } catch (e) {
    console.error('smoke error:', e)
  }
  console.log('SMOKE_RESULT:', pass ? 'PASS' : 'FAIL')
  app.exit(pass ? 0 : 1)
})
