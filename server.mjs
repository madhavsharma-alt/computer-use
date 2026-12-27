import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { BridgeError, buildHelper, createHelper } from './helper.mjs'

const STATUS = { invalid: 400, permission: 403, gone: 404, focus: 409, blocked: 409, hidden: 409 }
const MAX_BODY = 256 * 1024
const HELD_BUTTON_MS = 10_000
const NAMED_KEY = /^(Enter|Tab|Escape|Backspace|Delete|Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown|F([1-9]|1[0-2]))$/

const invalid = (message) => new BridgeError('invalid', message)

/** Checks events from the network and returns copies holding only known fields. */
export function parseEvents(events) {
  if (!Array.isArray(events) || !events.length || events.length > 500) throw invalid('events must be a list of 1 to 500 items')
  return events.map((event) => {
    const number = (name) => {
      const value = event[name]
      if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 100_000) throw invalid(`${name} must be a number`)
      return value
    }
    const oneOf = (name, allowed, fallback) => {
      const value = event[name] ?? fallback
      if (!allowed.includes(value)) throw invalid(`${name} must be one of ${allowed.join(', ')}`)
      return value
    }
    const type = event?.type
    const modifiers = event?.modifiers ?? []
    if (!Array.isArray(modifiers) || modifiers.some((name) => !['cmd', 'shift', 'alt', 'ctrl'].includes(name))) throw invalid('modifiers must be cmd, shift, alt or ctrl')
    switch (type) {
      case 'click':
      case 'down':
      case 'up':
        return { type, modifiers, x: number('x'), y: number('y'), button: oneOf('button', ['left', 'right', 'middle'], 'left'), count: oneOf('count', [1, 2, 3], 1) }
      case 'move':
        return { type, modifiers, x: number('x'), y: number('y') }
      case 'scroll':
        return { type, modifiers, x: number('x'), y: number('y'), dx: number('dx'), dy: number('dy') }
      case 'key':
        if (typeof event.key !== 'string' || !([...event.key].length === 1 || NAMED_KEY.test(event.key))) throw invalid('Unsupported key')
        return { type, modifiers, key: event.key }
      case 'focus':
        return { type }
      case 'text':
        if (typeof event.text !== 'string' || event.text.length > 5000) throw invalid('text must be a string of at most 5000 characters')
        return { type, text: event.text }
      default:
        throw invalid('Unknown event type')
    }
  })
}

/** Limits a target list to what the command line allowed. */
export function applyScope(list, scope = {}) {
  if (scope.app) return { windows: list.windows.filter((item) => [item.app, item.bundleId].some((name) => name.toLowerCase() === scope.app.toLowerCase())), screens: [] }
  if (scope.target) return { windows: list.windows.filter((item) => item.target === scope.target), screens: list.screens.filter((item) => item.target === scope.target) }
  return list
}

/**
 * Serves the mirror on 127.0.0.1.
 * scope: {} for anything, { app } for one app's windows, { target } for one window or screen.
 */
export async function startServer({ scope = {}, port = 0, helper, log } = {}) {
  helper ??= createHelper(await buildHelper(log))
  const token = randomBytes(24).toString('base64url')
  const expected = Buffer.from(`Bearer ${token}`)
  const page = await readFile(new URL('./index.html', import.meta.url))
  const frames = new Map()
  let heldTimer

  function authorize(request) {
    const given = Buffer.from(request.headers.authorization ?? '')
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new BridgeError('unauthorized', 'Open the exact link that screen-bridge printed')
  }

  function checkTarget(target) {
    if (typeof target !== 'string' || !/^(window|screen):\d{1,10}$/.test(target)) throw invalid('Bad target')
    if ((scope.target && target !== scope.target) || (scope.app && !target.startsWith('window:'))) throw new BridgeError('permission', 'That target is outside what this session may control')
    return { target, app: scope.app }
  }

  async function readJson(request) {
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > MAX_BODY) throw invalid('Request too large')
      chunks.push(chunk)
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString()) ?? {}
    } catch {
      throw invalid('Body must be JSON')
    }
  }

  function frame(body) {
    // Viewers of the same target share one capture.
    if (!frames.has(body.target)) frames.set(body.target, helper.call('frame', body).finally(() => frames.delete(body.target)))
    return frames.get(body.target)
  }

  async function route(request, response) {
    const url = new URL(request.url, 'http://localhost')
    const json = (value) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    const name = `${request.method} ${url.pathname}`

    if (name === 'GET /') {
      return response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"
      }).end(page)
    }
    authorize(request)
    if (name === 'GET /targets') return json(applyScope(await helper.call('list'), scope))
    if (name === 'GET /frame') {
      const { jpeg, region } = await frame(checkTarget(url.searchParams.get('target')))
      const hash = createHash('sha1').update(jpeg).update(region.join()).digest('hex')
      if (url.searchParams.get('last') === hash) return response.writeHead(204).end()
      return response.writeHead(200, { 'content-type': 'image/jpeg', 'x-region': region.join(), 'x-hash': hash }).end(Buffer.from(jpeg, 'base64'))
    }
    if (name === 'POST /input') {
      const body = await readJson(request)
      const target = checkTarget(body.target)
      const events = parseEvents(body.events)
      clearTimeout(heldTimer)
      const { held } = await helper.call('input', { ...target, events }, 120_000)
      clearTimeout(heldTimer)
      // A viewer that vanished mid-drag must not leave the real mouse button stuck down.
      if (held) heldTimer = setTimeout(() => helper.call('release').catch(() => {}), HELD_BUTTON_MS)
      return json({ ok: true })
    }
    response.writeHead(404).end()
  }

  const server = createServer(async (request, response) => {
    response.setHeader('cache-control', 'no-store')
    response.setHeader('x-content-type-options', 'nosniff')
    response.setHeader('referrer-policy', 'no-referrer')
    // Blocks DNS rebinding: a hostile site resolving to 127.0.0.1 still sends its own Host.
    const { port } = server.address() ?? {}
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host)) return response.writeHead(421).end()
    try {
      await route(request, response)
    } catch (error) {
      if (response.headersSent) return response.destroy()
      const status = error.code === 'unauthorized' ? 401 : STATUS[error.code] ?? 500
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ code: error.code, error: error.message }))
    }
  })

  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/#${token}`,
    close() {
      clearTimeout(heldTimer)
      helper.close()
      server.close()
      server.closeAllConnections()
    }
  }
}
