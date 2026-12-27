import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { access, mkdir, readFile, rename } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const SOURCE = fileURLToPath(new URL('./helper.swift', import.meta.url))

export class BridgeError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** Compiles helper.swift once per version of its source and returns the cached binary. */
export async function buildHelper(log = () => {}) {
  const hash = createHash('sha256').update(await readFile(SOURCE)).update(process.arch).digest('hex').slice(0, 16)
  const directory = join(homedir(), 'Library/Caches/screen-bridge')
  const binary = join(directory, `helper-${hash}`)
  try {
    await access(binary)
    return binary
  } catch {}

  log('Building the native helper (first run only)...')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const partial = `${binary}.${process.pid}`
  try {
    await promisify(execFile)('/usr/bin/swiftc', ['-O', '-swift-version', '5', SOURCE, '-o', partial], { timeout: 300_000 })
  } catch (error) {
    throw new BridgeError('build', `Could not build the native helper. Install Apple's tools with: xcode-select --install\n${error.stderr || error.message}`)
  }
  await rename(partial, binary) // atomic, so a parallel run never sees half a binary
  return binary
}

/**
 * Wraps the binary in a throwaway app bundle with its own identifier.
 * macOS tells screen capture clients apart by bundle ID: two processes without one deadlock each other,
 * so a second screen-bridge session would freeze both.
 */
function makeBundle(binary) {
  const root = mkdtempSync(join(tmpdir(), 'screen-bridge-'))
  const contents = join(root, 'Helper.app/Contents')
  const executable = join(contents, 'MacOS/helper')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  copyFileSync(binary, executable, constants.COPYFILE_FICLONE)
  writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.screen-bridge.${randomUUID()}</string>
<key>CFBundleExecutable</key><string>helper</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`)
  return { executable, remove: () => rmSync(root, { recursive: true, force: true }) }
}

/** Runs the helper process, restarting it on the next call if it crashed or hung. */
export function createHelper(binary) {
  let child
  let nextId = 1
  let closed = false
  const pending = new Map()

  function start() {
    const bundle = makeBundle(binary)
    const current = spawn(bundle.executable, [], { stdio: 'pipe' })
    let complaints = '' // macOS logs harmless noise here, so it is shown only after a crash
    current.stderr.on('data', (chunk) => { complaints = (complaints + chunk).slice(-2000) })
    const fail = () => {
      bundle.remove()
      if (child === current) child = undefined
      for (const [id, call] of pending) {
        if (call.child !== current) continue
        pending.delete(id)
        clearTimeout(call.timer)
        call.reject(new BridgeError('internal', `The native helper stopped. ${complaints}`.trim()))
      }
    }
    current.on('error', fail)
    current.on('exit', fail)
    current.stdin.on('error', () => {}) // a write racing with exit; 'exit' rejects the call
    createInterface({ input: current.stdout }).on('line', (line) => {
      const { id, data, code, error } = JSON.parse(line)
      const call = pending.get(id)
      if (!call) return
      pending.delete(id)
      clearTimeout(call.timer)
      if (error) call.reject(new BridgeError(code, error))
      else call.resolve(data)
    })
    return current
  }

  return {
    call(cmd, body = {}, timeout = 10_000) {
      if (closed) return Promise.reject(new BridgeError('internal', 'Shutting down'))
      child ??= start()
      const current = child
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new BridgeError('internal', 'The native helper did not respond'))
          current.stdin.end() // lets it release a held button
          if (child === current) child = undefined
          setTimeout(() => current.kill('SIGKILL'), 1000).unref()
        }, timeout)
        pending.set(id, { resolve, reject, timer, child: current })
        current.stdin.write(`${JSON.stringify({ ...body, id, cmd })}\n`)
      })
    },
    close() {
      closed = true
      child?.stdin.end()
    }
  }
}
