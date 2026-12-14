/**
 * Process launching for git and project build tools.
 *
 * Two rules shape this file. Arguments are always passed as an argv array, so a
 * branch name or a commit message can never become shell syntax. And every
 * failure resolves instead of throwing raw: the caller gets a structured
 * record with the exit code, both streams, and whether the timeout fired.
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve as resolvePath } from 'node:path'

/** Environment variables that must never reach a child process. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)/i

/**
 * Build the environment for a child process: the caller's additions over the
 * current environment, minus anything that looks like a stored secret, unless
 * the caller explicitly supplies it.
 */
export function childEnv(extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (SECRET_NAME.test(key)) continue
    env[key] = value
  }
  // A minimal, stable, non-interactive identity for git/fetch operations.
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_ASKPASS = 'echo'
  env.GCM_INTERACTIVE = 'never'
  env.LC_ALL = 'C'
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined || value === null) continue
    env[key] = String(value)
  }
  return env
}

/**
 * Run one command and resolve with its outcome. Never rejects for a non-zero
 * exit: callers branch on `ok`.
 *
 * @param {string} file executable name or absolute path
 * @param {string[]} args argv, never a shell string
 * @param {{cwd?:string, env?:Record<string,string>, timeoutMs?:number,
 *          maxBuffer?:number, input?:string, signal?:AbortSignal}} options
 */
export function run(file, args, options = {}) {
  const {
    cwd = process.cwd(),
    env = {},
    timeoutMs = 120_000,
    maxBuffer = 32 * 1024 * 1024,
    input,
    signal,
  } = options

  return new Promise((resolvePromise) => {
    const started = Date.now()
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolvePromise({ ...value, ms: Date.now() - started, argv: [file, ...args] })
    }

    if (cwd && !existsSync(cwd)) {
      finish({ ok: false, code: null, stdout: '', stderr: `working directory does not exist: ${cwd}`, timedOut: false })
      return
    }

    let child
    try {
      child = execFile(
        file,
        args,
        {
          cwd,
          env: childEnv(env),
          timeout: timeoutMs,
          maxBuffer,
          windowsHide: true,
          encoding: 'utf8',
          signal,
        },
        (error, stdout, stderr) => {
          const timedOut = error?.killed === true || error?.signal === 'SIGTERM'
          finish({
            ok: error === null || error === undefined,
            code: typeof error?.code === 'number' ? error.code : error === null ? 0 : null,
            stdout: stdout ?? '',
            stderr: stderr ?? (error ? String(error.message ?? error) : ''),
            timedOut,
          })
        },
      )
    } catch (error) {
      finish({ ok: false, code: null, stdout: '', stderr: String(error?.message ?? error), timedOut: false })
      return
    }

    if (typeof input === 'string' && child.stdin) {
      child.stdin.end(input)
    } else if (child.stdin) {
      child.stdin.end()
    }
  })
}

/** One git invocation. */
export function git(args, options = {}) {
  const binary = options.gitPath ?? 'git'
  return run(binary, args, options)
}

/**
 * Run a project build/tool command. A string command is split on whitespace
 * except for quoted runs, which keeps `cmd /c "..."` usable without a shell.
 */
export function runCommand(command, options = {}) {
  const parts = tokenize(command)
  if (parts.length === 0) {
    return Promise.resolve({ ok: false, code: null, stdout: '', stderr: 'empty command', timedOut: false, argv: [] })
  }
  const resolved = resolveTool(parts[0], parts.slice(1))
  if (resolved === null) {
    return Promise.resolve({
      ok: false,
      code: null,
      stdout: '',
      stderr: `command not found on PATH: ${parts[0]}`,
      timedOut: false,
      argv: parts,
      missing: parts[0],
    })
  }
  return run(resolved.file, [...resolved.prefix, ...parts.slice(1)], options)
}

/**
 * Resolve a tool name to something `execFile` can actually start.
 *
 * On Windows a package manager is a `.cmd` shim, and Node's `execFile` cannot
 * launch `.bat`/`.cmd` without a shell — it fails with ENOENT and no exit code,
 * which is exactly how "the test command exited null" happens. Launching the
 * shim's real JavaScript entry point with the current Node binary keeps argv
 * an array, so a branch name or message can never become shell syntax.
 *
 * @param {string} name tool name, or an absolute path
 * @param {string[]} args the arguments that will follow, for the shell fallback
 * @returns {{file: string, prefix: string[]}|null}
 */
export function resolveTool(name, args = []) {
  if (name === undefined || name === null || name === '') return null
  const hasSeparator = /[\\/]/.test(name)

  if (process.platform !== 'win32') return { file: name, prefix: [] }

  // A command that already carries an executable extension is taken as written.
  if (/\.(exe|com)$/i.test(name)) return { file: name, prefix: [] }
  if (/\.(js|mjs|cjs)$/i.test(name)) return { file: process.execPath, prefix: [name] }

  const shim = findOnPath(`${name}.cmd`) ?? findOnPath(`${name}.exe`) ?? (hasSeparator ? name : null)
  if (shim === null) return null
  if (/\.exe$/i.test(shim)) return { file: shim, prefix: [] }

  // A Windows shim: run its JavaScript entry point directly when one exists.
  const cli = packageManagerCli(shim, name)
  if (cli !== null) return { file: process.execPath, prefix: [cli] }

  // No JavaScript entry point found: run through the command processor. Every
  // argument is validated first, so no argument can terminate the quoting.
  if (argsAreShellSafe(args)) return { file: process.env.ComSpec ?? 'cmd.exe', prefix: ['/d', '/s', '/c', shim] }
  return null
}

/** Reject arguments that could escape cmd.exe quoting. */
export function argsAreShellSafe(argv) {
  if (!Array.isArray(argv)) return true
  return argv.every((arg) => typeof arg === 'string' && !/["\r\n%]/.test(arg))
}

/** Find a file on PATH without a shell. */
export function findOnPath(fileName) {
  const pathVar = process.env.PATH ?? process.env.Path ?? ''
  const separator = process.platform === 'win32' ? ';' : ':'
  for (const dir of pathVar.split(separator)) {
    if (dir.trim() === '') continue
    const candidate = join(dir.trim(), fileName)
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      continue
    }
  }
  return null
}

/**
 * The JavaScript entry point a Windows package-manager shim runs.
 *
 * `npm.cmd` sits beside `node.exe` and calls
 * `<dir>\node_modules\npm\bin\npm-cli.js`; pnpm and yarn follow the same layout.
 * Reading the shim is unnecessary: the conventional location is checked
 * directly, then the shim's own text as a fallback.
 */
function packageManagerCli(shimPath, name) {
  const dir = dirname(shimPath)
  const candidates = [
    join(dir, 'node_modules', name, 'bin', `${name}-cli.js`),
    join(dir, 'node_modules', name, 'bin', `${name}.js`),
    join(dir, 'node_modules', 'corepack', 'dist', `${name}.js`),
    join(dir, 'node_modules', '@pnpm', 'exe', 'dist', 'pnpm.cjs'),
    join(dir, 'node_modules', 'yarn', 'bin', 'yarn.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  // Last resort: read the shim text and take the quoted .js path it invokes.
  try {
    const text = readFileSync(shimPath, 'utf8')
    const match = /"([^"]+\.(?:c?js|mjs))"/.exec(text)
    if (match !== null) {
      const resolved = match[1].replace(/%~dp0/gi, `${dir}\\`).replace(/\\/g, '/')
      if (existsSync(resolved)) return resolved
    }
  } catch {
    // A shim that cannot be read is handled by the caller's fallback.
  }
  return null
}

/** Split a command line into argv, honouring single and double quotes. */
export function tokenize(command) {
  const out = []
  let current = ''
  let quote = null
  let has = false
  for (const ch of String(command)) {
    if (quote !== null) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      has = true
      continue
    }
    if (/\s/.test(ch)) {
      if (has) {
        out.push(current)
        current = ''
        has = false
      }
      continue
    }
    current += ch
    has = true
  }
  if (has) out.push(current)
  return out
}

/** Resolve a user-supplied directory against a base, keeping it absolute. */
export function absoluteCwd(base, candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return base
  return resolvePath(base, candidate)
}
