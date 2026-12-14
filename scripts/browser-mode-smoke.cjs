/**
 * Smoke test for per-session browser modes (src/main/sessions.ts + hooks/emit.mjs).
 *   npx electron scripts/browser-mode-smoke.cjs
 * For each mode (embedded / external / off) verifies the claude launch flags
 * (embedded → --no-chrome + cockpit-browser MCP; external → --chrome, no
 * embedded MCP; off → --no-chrome only), that --resume survives (so switching
 * mode via restart keeps the conversation), that the pane env advertises the
 * mode as CLAUDE_COCKPIT_BROWSER, and that the SessionStart hook's context
 * matches it. No real claude is launched. Prints "SMOKE_RESULT: PASS".
 */
const { app } = require('electron')
const path = require('path')
const os = require('os')
const esbuild = require('esbuild')
const fs = require('fs')
const { execFileSync } = require('child_process')
const { pathToFileURL } = require('url')

const ROOT = path.join(__dirname, '..')

app.whenReady().then(async () => {
  let pass = false
  try {
    // Emit inside the repo so node_modules (node-pty, chokidar) resolve.
    const outfile = path.join(ROOT, 'node_modules', '.cache', 'cockpit-browser-mode-smoke.mjs')
    fs.mkdirSync(path.dirname(outfile), { recursive: true })
    await esbuild.build({
      entryPoints: [path.join(ROOT, 'src', 'main', 'sessions.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      external: ['electron', '@homebridge/node-pty-prebuilt-multiarch', 'chokidar'],
      outfile,
      logLevel: 'silent'
    })
    const { SessionManager } = await import(pathToFileURL(outfile).href)
    const mgr = new SessionManager(
      0,
      { mcpConfig: '/tmp/cockpit-browser.mcp.json', port: 1 },
      { mcpConfig: '/tmp/cockpit-sessions.mcp.json', port: 2 }
    )

    const results = []
    for (const mode of ['embedded', 'external', 'off']) {
      // The same override sessions:set-browser-mode passes to restart().
      const options = {
        dangerouslySkipPermissions: true,
        extraArgs: '',
        chrome: mode !== 'off',
        externalChrome: mode === 'external'
      }
      const launch = mgr.buildLaunch({
        command: 'claude', cwd: os.tmpdir(), options, resumeId: 'conv-123', kind: 'normal', tmuxName: null
      })
      const env = mgr.paneEnv('pane-x', options)
      const note = JSON.parse(
        execFileSync('node', [path.join(ROOT, 'hooks', 'emit.mjs')], {
          input: '{"hook_event_name":"SessionStart"}',
          env: { ...process.env, CLAUDE_COCKPIT: '1', CLAUDE_COCKPIT_BROWSER: env.CLAUDE_COCKPIT_BROWSER }
        }).toString()
      ).hookSpecificOutput.additionalContext

      const hasEmbeddedMcp = launch.includes('cockpit-browser.mcp.json')
      const ok =
        env.CLAUDE_COCKPIT_BROWSER === mode &&
        launch.includes('--resume conv-123') &&
        launch.includes('cockpit-sessions.mcp.json') &&
        (mode === 'external'
          ? launch.includes('--chrome') && !launch.includes('--no-chrome') && !hasEmbeddedMcp &&
            /real Chrome browser/.test(note)
          : launch.includes('--no-chrome') && hasEmbeddedMcp === (mode === 'embedded') &&
            /Use external Chrome/.test(note))
      results.push(ok)
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${mode}: ${launch}`)
    }
    pass = results.every(Boolean)
  } catch (e) {
    console.error('smoke error:', e)
  }
  console.log('SMOKE_RESULT:', pass ? 'PASS' : 'FAIL')
  app.exit(pass ? 0 : 1)
})
