// Drives a real fixture app through a real Chrome. Takes over the mouse and keyboard focus for under a minute.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'
import { buildHelper, createHelper } from '../helper.mjs'
import { startServer } from '../server.mjs'

const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const directory = mkdtempSync(join(tmpdir(), 'screen-bridge-test-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const closers = []
const started = Date.now()
const step = (name) => console.log(`${name} at ${Date.now() - started} ms`)

async function until(check, what, ms = 5000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}; page: ${await page?.evaluate(`JSON.stringify([document.getElementById('status').textContent, document.getElementById('target').value, document.hidden, performance.getEntriesByType('resource').slice(-3).map((e) => [e.name.slice(-30), Math.round(e.duration)])])`)}`)
    await sleep(40)
  }
}

async function openPage(url, headless) {
  const chrome = spawn(CHROME, [`--user-data-dir=${mkdtempSync(join(directory, 'chrome-'))}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--window-position=150,60', '--window-size=1100,850', ...(headless ? ['--headless=new'] : []), url], { stdio: ['ignore', 'ignore', 'pipe'] })
  closers.push(() => { chrome.kill('SIGKILL'); chrome.stderr.destroy() })
  const endpoint = await new Promise((resolve, reject) => {
    chrome.on('error', reject)
    createInterface({ input: chrome.stderr }).on('line', (line) => { const m = line.match(/ws:\/\/([^/]+)/); if (m) resolve(m[1]) })
  })
  const tab = await until(async () => (await (await fetch(`http://${endpoint}/json`)).json()).find((t) => t.type === 'page' && /^(http:|data:)/.test(t.url)), 'the tab')
  const socket = new WebSocket(tab.webSocketDebuggerUrl)
  closers.push(() => socket.close())
  await new Promise((resolve) => socket.addEventListener('open', resolve))
  let id = 0
  const waiting = new Map()
  socket.addEventListener('message', ({ data }) => { const m = JSON.parse(data); waiting.get(m.id)?.(m); waiting.delete(m.id) })
  const cdp = (method, params = {}) => new Promise((resolve) => { waiting.set(++id, resolve); socket.send(JSON.stringify({ id, method, params })) })
  const evaluate = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.result.value
  const mouse = (type, x, y, extra = {}) => cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra })
  const page = {
    cdp, evaluate,
    shown: async () => (await evaluate(`document.getElementById('canvas').dataset.region`)).split(',').map(Number),
    status: () => evaluate(`document.getElementById('status').textContent`),
    // Points in the mirrored target to pixels in the page, using the frame that is on screen.
    async locate(x, y) {
      const box = await evaluate(`(() => { const b = document.getElementById('canvas').getBoundingClientRect(); return [b.left, b.top, b.width, b.height] })()`)
      const [rx, ry, rw, rh] = page.region
      return [box[0] + ((x - rx) / rw) * box[2], box[1] + ((y - ry) / rh) * box[3]]
    },
    async click(x, y, extra = {}) {
      const at = await page.locate(x, y)
      await mouse('mouseMoved', ...at, { button: 'none' })
      await mouse('mousePressed', ...at, extra)
      await mouse('mouseReleased', ...at, extra)
    },
    async drag(from, to) {
      const [a, b] = [await page.locate(...from), await page.locate(...to)]
      await mouse('mousePressed', ...a)
      for (let i = 1; i <= 5; i++) await mouse('mouseMoved', a[0] + ((b[0] - a[0]) * i) / 5, a[1] + ((b[1] - a[1]) * i) / 5, { buttons: 1 })
      await mouse('mouseReleased', ...b)
    },
    async wheel(x, y, deltaY) { await mouse('mouseWheel', ...(await page.locate(x, y)), { button: 'none', deltaX: 0, deltaY }) },
    insert: (text) => cdp('Input.insertText', { text }),
    async key(key, code, vk, modifiers = 0) { for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: vk, modifiers }) },
    async shot(name) { if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, name), Buffer.from((await cdp('Page.captureScreenshot')).result.data, 'base64')) }
  }
  return page
}

let fixture, page, bridge, target
const events = []
const TITLE = 28 // refined from the real window size below
let top = TITLE
const seen = (name) => events.filter((e) => e.event === name).map((e) => e.value)
const command = async (name) => { const n = seen('done').length; fixture.stdin.write(`${name}\n`); await until(() => seen('done').length > n, name); await sleep(250) }
const api = async (path, options) => { const url = new URL(bridge.url); return fetch(url.origin + path, { ...options, headers: { authorization: `Bearer ${url.hash.slice(1)}` } }) }
const input = async (to, ...list) => { const r = await api('/input', { method: 'POST', body: JSON.stringify({ target: to, events: list }) }); return { status: r.status, ...(await r.json()) } }
const region = async (to = target) => (await api(`/frame?target=${to}`)).headers.get('x-region').split(',').map(Number)
const settle = async () => { await sleep(400); page.region = await page.shown() }

before(async () => {
  const binary = join(directory, 'Fixture')
  execFileSync('/usr/bin/swiftc', ['-swift-version', '5', new URL('./fixture.swift', import.meta.url).pathname, '-o', binary])
  fixture = spawn(binary, { stdio: ['pipe', 'pipe', 'inherit'] })
  closers.push(() => fixture.kill())
  createInterface({ input: fixture.stdout }).on('line', (line) => events.push(JSON.parse(line)))
  await until(() => seen('ready').length, 'the fixture', 20_000)
  step('fixture ready')
  bridge = await startServer({ scope: { app: 'Fixture' } })
  closers.push(() => bridge.close())
  step('bridge ready')
  target = (await until(async () => (await (await api('/targets')).json()).windows.find((w) => w.title === 'Fixture One'), 'the window')).target
  page = await openPage(bridge.url, true)
  step('page open')
  await until(async () => (await page.status()) === 'Live', 'the first frame')
  step('live')
  await settle()
  top = page.region[3] - 400
})
after(async () => { for (const close of closers.reverse()) close(); await sleep(500); step('tests done'); rmSync(directory, { recursive: true, force: true, maxRetries: 5 }) })

test('typing: layout keys, unicode, newline, shortcut, long text', async () => {
  await page.shot('window.png')
  await page.click(100, top + 50)
  const text = 'Hello, World! @#$%^&*()_+{}|:"<>? ~`[]\\;\'./ é ñ € 日本 👩‍💻\nline two'
  await page.insert(text)
  await until(() => seen('text').at(-1) === text, `text, got ${JSON.stringify(seen('text').at(-1))}`)
  await page.key('a', 'KeyA', 65, 4)
  await page.key('Backspace', 'Backspace', 8)
  await until(() => seen('text').at(-1) === '', 'select all and delete')
  const long = 'The quick brown fox jumps over it. '.repeat(40)
  await page.insert(long)
  await until(() => seen('text').at(-1) === long, 'long text', 25_000)
  await command('clear')
})

test('mouse: exact position, double click, right click, drag, scroll', async () => {
  await page.click(200, top + 200)
  await until(() => seen('down').length === 1, 'click')
  const [x, y, count] = seen('down')[0]
  assert.ok(Math.abs(x - 200) <= 1 && Math.abs(y - 100) <= 1, `landed at ${x},${y}`)
  assert.equal(count, 1)
  await sleep(700)
  await page.click(200, top + 200)
  await page.click(200, top + 200, { clickCount: 2 })
  await until(() => seen('down').length === 3, 'double click')
  assert.equal(seen('down')[2][2], 2)
  await page.click(210, top + 210, { button: 'right' })
  await until(() => seen('right').length === 1, 'right click')
  const ups = seen('up').length
  await page.drag([50, top + 120], [300, top + 220])
  await until(() => seen('up').length === ups + 1, 'drag end')
  assert.ok(seen('drag').length >= 1)
  const end = seen('up').at(-1)
  assert.ok(Math.abs(end[0] - 300) <= 1 && Math.abs(end[1] - 120) <= 1, `dragged to ${end}`)
  await page.wheel(200, top + 200, 120)
  await until(() => seen('scroll').some(([, dy]) => dy < 0), 'scroll')
})

test('menus and sheets are shown and clickable', async () => {
  await page.click(90, top + 325)
  await until(async () => { const r = await region(); return r[3] > top + 401 && r }, 'the menu in the frame')
  await settle()
  await page.shot('menu.png')
  await page.click(90, top + 325 + 11 * 24) // the 12th item, below the window's own edge
  await until(() => seen('picked').length === 1, 'menu choice')
  assert.equal(seen('picked')[0], 'Item 12')
  await settle()
  await page.click(250, top + 325)
  await until(() => seen('sheet').length, 'the sheet')
  await sleep(700)
  await settle()
  await page.shot('sheet.png')
  const r = await input(target, { type: 'key', key: 'F5' })
  assert.equal(r.status, 200, `keys with a sheet open: ${r.error}`)
  // Find the button from the sheet's own geometry: centred in the window.
  for (const y of [top + 170, top + 190, top + 210, top + 230, top + 250, top + 90, top + 65]) {
    if (seen('sheetClosed').length) break
    await page.click(250, y)
    await sleep(250)
  }
  await until(() => seen('sheetClosed').length, 'the sheet to close')
  await sleep(500)
})

test('follows a moved, resized, covered or minimised window', async () => {
  await settle()
  const before = seen('down').length
  await command('move')
  await page.click(200, top + 200)
  await until(() => seen('down').length === before + 1, 'click after move')
  assert.ok(Math.abs(seen('down').at(-1)[0] - 200) <= 1)
  await command('resize')
  await until(async () => (await region())[2] === 560, 'the new size')
  await command('second')
  assert.deepEqual((await region()).slice(0, 2), [0, 0])
  assert.equal((await input(target, { type: 'click', x: 300, y: top + 250 })).status, 200)
  await sleep(200)
  assert.ok(Math.abs(seen('down').at(-1)[1] - 150) <= 1, 'the click reached the chosen window, not the one covering it')
  await command('unsecond')
  await command('minimize')
  await sleep(700)
  assert.equal((await api(`/frame?target=${target}`)).status, 409)
  await page.evaluate(`document.getElementById('front').click()`)
  await until(async () => (await api(`/frame?target=${target}`)).status === 200 && (await page.status()) === 'Live', 'the window to come back')
  assert.equal((await input(target, { type: 'click', x: 200, y: top + 200 })).status, 200)
  await sleep(300)
  assert.ok(Math.abs(seen('down').at(-1)[0] - 200) <= 1)
})

test('stops typing when another app takes focus', async () => {
  await input(target, { type: 'click', x: 100, y: top + 50 })
  const typing = input(target, { type: 'text', text: 'z'.repeat(1500) })
  await sleep(500)
  const thief = spawn(join(directory, 'Fixture'), { stdio: ['pipe', 'pipe', 'inherit'] }) // comes to the front with its own text box ready
  let leaked = ''
  const ready = new Promise((resolve) => createInterface({ input: thief.stdout }).on('line', (line) => {
    const { event, value } = JSON.parse(line)
    if (event === 'ready') resolve()
    if (event === 'text') leaked = value
  }))
  await ready
  const other = createHelper(await buildHelper()) // macOS may refuse a plain activate, so bring it forward the way the tool does
  const theirs = (await other.call('list')).windows.find((w) => w.title === 'Fixture One' && w.target !== target).target
  await other.call('input', { target: theirs, events: [{ type: 'focus' }] })
  other.close()
  const result = await typing
  await sleep(300)
  thief.kill()
  assert.equal(result.status, 409, `expected typing to stop, typed ${seen('text').at(-1).length}`)
  assert.equal(leaked, '')
  await command('clear')
})

test('whole screen: clicks land under the mirror browser, never on it', async () => {
  const wide = await startServer({})
  closers.push(() => wide.close())
  const url = new URL(wide.url)
  const call = async (path, options) => (await fetch(url.origin + path, { ...options, headers: { authorization: `Bearer ${url.hash.slice(1)}` } }))
  const screen = (await (await call('/targets')).json()).screens.find((s) => s.main).target
  await input(target, { type: 'click', x: 200, y: top + 200 })
  await openPage(wide.url, false).then((p) => { page = p })
  await until(async () => (await page.status()) === 'Choose what to show', 'the picker')
  await page.evaluate(`document.getElementById('target').value = '${screen}'`)
  await until(async () => (await page.evaluate(`document.getElementById('canvas').width`)) > 1500, 'screen frame')
  await sleep(500)
  await page.shot('screen.png')
  const listed = (await (await call('/targets')).json()).windows
  assert.ok(!listed.some((w) => w.title.includes('Screen Bridge')), 'the mirror is not offered as a target')
  page.region = await page.shown()
  const origin = JSON.parse(execFileSync('swift', ['-e', `import CoreGraphics
let w = (CGWindowListCopyWindowInfo([.optionIncludingWindow], ${target.split(':')[1]}) as! [[String: Any]])[0][kCGWindowBounds as String] as! [String: Any]
print("[\\(w["X"]!),\\(w["Y"]!)]")`]).toString())
  const before = seen('down').length
  await page.click(origin[0] + 200, origin[1] + top + 200)
  await until(() => seen('down').length === before + 1, `a click beneath the mirror`)
  assert.ok(Math.abs(seen('down').at(-1)[0] - 200) <= 1)
})

test('drives a Chromium app too, the engine behind Electron apps', async () => {
  const html = '<title>Target Page</title><body style="margin:0"><textarea style="width:100vw;height:100vh"></textarea>'
  const chrome = await openPage('data:text/html,' + encodeURIComponent(html), false)
  const wide = await startServer({})
  closers.push(() => wide.close())
  const url = new URL(wide.url)
  const call = (path, body) => fetch(url.origin + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${url.hash.slice(1)}` }, body: body && JSON.stringify(body) })
  const { target: to } = await until(async () => (await (await call('/targets')).json()).windows.find((w) => w.title.includes('Target Page')), 'the Chrome window')
  const text = 'Hello Chromium, 100% "exact" — é 日本\nnext'
  const value = () => chrome.evaluate(`document.querySelector('textarea').value`)
  const steps = [{ type: 'click', x: 400, y: 500 }, { type: 'text', text }]
  assert.deepEqual(await (await call('/input', { target: to, events: steps })).json(), { ok: true })
  await until(async () => (await value()) === text, 'the text in Chrome')
  await call('/input', { target: to, events: [{ type: 'key', key: 'a', modifiers: ['cmd'] }, { type: 'key', key: 'Backspace' }] })
  await until(async () => (await value()) === '', 'shortcuts in Chrome')
})

test('a closed window is reported, not guessed', async () => {
  await command('close')
  assert.equal((await input(target, { type: 'click', x: 10, y: 10 })).status, 404)
})
