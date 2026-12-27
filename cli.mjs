#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { BridgeError, buildHelper, createHelper } from './helper.mjs'
import { startServer } from './server.mjs'

const HELP = `Mirror a Mac app or screen into a local web page a browser agent can control.

Usage: screen-bridge [options]

  --app <name>      Only this app's windows (name or bundle ID)
  --window <id>     Only this window (IDs come from --list)
  --screen <id>     Only this whole screen ("main" or an ID from --list)
  --port <number>   Port on 127.0.0.1 (default: any free port)
  --list            Print open windows and screens, then exit
  --help            Show this help

With no target, the page lets you pick any window or screen.`

/** Turns command line choices into a scope, failing early when nothing matches. */
function chooseScope({ app, window, screen }, { windows, screens }) {
  if (window) {
    if (!windows.some((item) => item.target === `window:${window}`)) throw new BridgeError('invalid', `No window with ID ${window}. Run with --list to see them`)
    return { target: `window:${window}` }
  }
  if (screen) {
    const match = screens.find((item) => (screen === 'main' ? item.main : item.target === `screen:${screen}`))
    if (!match) throw new BridgeError('invalid', `No screen ${screen}. Run with --list to see them`)
    return { target: match.target }
  }
  if (!app) return {}
  const wanted = app.toLowerCase()
  const names = (item) => [item.app.toLowerCase(), item.bundleId.toLowerCase()]
  const exact = windows.filter((item) => names(item).includes(wanted))
  const matches = exact.length ? exact : windows.filter((item) => names(item).some((name) => name.includes(wanted)))
  const apps = [...new Set(matches.map((item) => item.bundleId || item.app))]
  if (!apps.length) throw new BridgeError('invalid', `No open window for "${app}". Open the app first, or run with --list`)
  if (apps.length > 1) throw new BridgeError('invalid', `"${app}" matches several apps: ${apps.join(', ')}`)
  return { app: apps[0] }
}

async function main() {
  const { values } = parseArgs({
    options: {
      app: { type: 'string' }, window: { type: 'string' }, screen: { type: 'string' }, port: { type: 'string', default: '0' },
      list: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
    }
  })
  if (values.help) return console.log(HELP)
  if (process.platform !== 'darwin') throw new BridgeError('invalid', 'screen-bridge only works on macOS')
  if ([values.app, values.window, values.screen].filter((value) => value !== undefined).length > 1) throw new BridgeError('invalid', 'Use only one of --app, --window and --screen')
  const port = Number(values.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new BridgeError('invalid', '--port must be between 0 and 65535')

  const helper = createHelper(await buildHelper(console.error))
  try {
    const permissions = await helper.call('permissions')
    const missing = [!permissions.screen && 'Screen Recording', !permissions.accessibility && 'Accessibility'].filter(Boolean)
    if (missing.length) throw new BridgeError('permission', `Allow ${missing.join(' and ')} for your terminal app in System Settings > Privacy & Security, then restart the terminal`)

    const list = await helper.call('list')
    if (values.list) {
      for (const item of list.windows) console.log(`${item.target.padEnd(16)}${item.app}: ${item.title || '(untitled)'}${item.onscreen ? '' : ' [not visible]'}`)
      for (const item of list.screens) console.log(`${item.target.padEnd(16)}${item.width}x${item.height}${item.main ? ' (main)' : ''}`)
      return helper.close()
    }
    const bridge = await startServer({ scope: chooseScope(values, list), port, helper })
    console.log(`Open this link in the browser your agent controls:\n\n  ${bridge.url}\n\nAnyone with the link can control the mirrored app. Ctrl-C stops it.`)
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => bridge.close())
  } catch (error) {
    helper.close()
    throw error
  }
}

main().catch((error) => {
  console.error(error.code === 'EADDRINUSE' ? 'That port is already in use' : error.message)
  process.exitCode = 1
})
