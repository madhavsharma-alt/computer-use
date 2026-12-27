import assert from 'node:assert/strict'
import { request as rawRequest } from 'node:http'
import { after, before, test } from 'node:test'
import { applyScope, parseEvents, startServer } from '../server.mjs'

const list = {
  windows: [{ target: 'window:1', app: 'Notes', bundleId: 'com.apple.Notes' }, { target: 'window:2', app: 'Mail', bundleId: 'com.apple.mail' }],
  screens: [{ target: 'screen:1', main: true }]
}
const calls = []
const helper = {
  async call(cmd, body) {
    calls.push({ cmd, body })
    if (cmd === 'list') return list
    if (cmd === 'frame') return { jpeg: Buffer.from('image').toString('base64'), region: [0, 0, 10, 20] }
    return { held: false }
  },
  close() {}
}
let bridge, base, headers
before(async () => {
  bridge = await startServer({ helper, scope: { app: 'com.apple.Notes' } })
  const url = new URL(bridge.url)
  base = url.origin
  headers = { authorization: `Bearer ${url.hash.slice(1)}` }
})
after(() => bridge.close())
const post = (body) => fetch(`${base}/input`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) })

test('everything but the page needs the token', async () => {
  assert.equal((await fetch(base)).status, 200)
  for (const path of ['/targets', '/frame?target=window:1', '/nope']) assert.equal((await fetch(base + path)).status, 401)
  assert.equal((await fetch(`${base}/targets`, { headers: { authorization: 'Bearer wrong' } })).status, 401)
  assert.equal((await fetch(`${base}/input`, { method: 'POST', body: '{}' })).status, 401)
})

test('rejects a foreign Host header', async () => {
  const status = await new Promise((resolve, reject) => rawRequest(base, { headers: { host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode) }).on('error', reject).end())
  assert.equal(status, 421)
})

test('stays inside the chosen scope', async () => {
  const targets = await (await fetch(`${base}/targets`, { headers })).json()
  assert.deepEqual(targets, { windows: [list.windows[0]], screens: [] })
  assert.equal((await fetch(`${base}/frame?target=screen:1`, { headers })).status, 403)
  assert.equal((await post({ target: 'screen:1', events: [{ type: 'text', text: 'x' }] })).status, 403)
  assert.deepEqual(applyScope(list, { target: 'screen:1' }), { windows: [], screens: list.screens })
  assert.equal(applyScope(list), list)
})

test('sends a frame once until it changes', async () => {
  const first = await fetch(`${base}/frame?target=window:1`, { headers })
  assert.equal(first.headers.get('x-region'), '0,0,10,20')
  assert.equal(await first.text(), 'image')
  assert.equal((await fetch(`${base}/frame?target=window:1&last=${first.headers.get('x-hash')}`, { headers })).status, 204)
})

test('bad input never reaches the helper', async () => {
  calls.length = 0
  const event = { type: 'click', x: 1, y: 1 }
  const bad = ['{', 'null', {}, { target: 'window:1' }, { target: 'window:x', events: [event] }, { target: 'window:1', events: [null] },
    { target: 'window:1', events: [{ type: 'click', x: 'a', y: 1 }] }, { target: 'window:1', events: [{ ...event, button: 'x' }] },
    { target: 'window:1', events: [{ type: 'key', key: 'Nope' }] }, { target: 'window:1', events: [{ type: 'text', text: 'x'.repeat(5001) }] },
    { target: 'window:1', events: [{ ...event, modifiers: ['fn'] }] }, 'x'.repeat(300_000)]
  for (const body of bad) assert.equal((await post(body)).status, 400, JSON.stringify(body)?.slice(0, 80))
  assert.equal(calls.length, 0)
})

test('good input is passed on with unknown fields dropped', async () => {
  calls.length = 0
  assert.equal((await post({ target: 'window:1', app: 'other', events: [{ type: 'click', x: 1, y: 2, extra: 1 }] })).status, 200)
  assert.deepEqual(calls, [{ cmd: 'input', body: { target: 'window:1', app: 'com.apple.Notes', events: [{ type: 'click', modifiers: [], x: 1, y: 2, button: 'left', count: 1 }] } }])
  assert.equal(parseEvents([{ type: 'key', key: 'é' }])[0].key, 'é')
})
