import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const children = []
let shuttingDown = false

function prefixStream(stream, prefix, color, out) {
  let buffer = ''
  stream.on('data', (chunk) => {
    buffer += chunk.toString()
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      out.write(`${color}${prefix}\x1b[0m ${line}\n`)
    }
  })
  stream.on('end', () => {
    if (buffer) out.write(`${color}${prefix}\x1b[0m ${buffer}\n`)
  })
}

function run(label, color, command, args) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, FORCE_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.push(child)
  prefixStream(child.stdout, `[${label}]`, color, process.stdout)
  prefixStream(child.stderr, `[${label}]`, color, process.stderr)
  child.on('exit', (code, signal) => {
    if (shuttingDown) return
    console.log(`${color}[${label}]\x1b[0m exited (code ${code ?? 'null'}, signal ${signal ?? 'none'})`)
    if (code !== 0) shutdown(1)
  })
  return child
}

function shutdown(code) {
  if (shuttingDown) return
  shuttingDown = true
  for (const child of children) {
    if (child.exitCode === null) {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
    }
  }
  setTimeout(() => process.exit(code), 300)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js')
if (!existsSync(viteBin)) {
  console.error('vite is not installed. Run `npm install` first.')
  process.exit(1)
}

console.log('\x1b[36m[aperture]\x1b[0m starting server + web client…\n')
run('server', '\x1b[35m', process.execPath, ['--watch', 'server/index.ts'])
run('web', '\x1b[36m', process.execPath, [viteBin, '--port', '5173'])
