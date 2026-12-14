/**
 * State paths and atomic JSON IO for the dsh-github bundle.
 *
 * Everything non-secret lives under `$DSH_HOME/github` (falling back to
 * `~/.dsh/github`): the project registry, per-project preferences, the task
 * journal used by the maintenance scheduler, and rotating logs. Nothing secret
 * is ever written here — tokens live in the credential store.
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** Resolve the DSH home the same way the Host does. */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return resolve(fromEnv.trim())
  const profile = process.env.DSH_PROFILE_DIR
  if (typeof profile === 'string' && profile.trim() !== '') return dirname(resolve(profile.trim()))
  return join(homedir(), '.dsh')
}

/** Root directory this bundle owns. */
export function stateDir() {
  return join(dshHome(), 'github')
}

/** Absolute path under the bundle's state root. */
export function statePath(...parts) {
  return join(stateDir(), ...parts)
}

/** Create a directory (recursively) unless it is already there. */
export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
  return dir
}

/**
 * Read a JSON document. A missing file, an empty file, and a corrupt file all
 * resolve to `fallback` — the next write repairs the file, and a broken cache
 * must never stop the plugin from loading.
 */
export async function readJson(path, fallback = undefined) {
  try {
    const raw = await readFile(path, 'utf8')
    if (raw.trim() === '') return fallback
    return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
  } catch {
    return fallback
  }
}

/**
 * Write a JSON document atomically: a temporary sibling, then a rename. The
 * bytes never carry a BOM, which `JSON.parse` would reject on the next start.
 */
export async function writeJson(path, value) {
  await ensureDir(dirname(path))
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    await rename(tmp, path)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return path
}

/** Resolve a user-supplied path against a base directory. */
export function resolveUnder(base, candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return base
  return isAbsolute(candidate) ? resolve(candidate) : resolve(base, candidate)
}

/** `true` when `child` is `parent` or sits inside it (case-insensitive on Windows). */
export function isInside(parent, child) {
  const norm = (value) => {
    const out = resolve(value).replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? out.toLowerCase() : out
  }
  const p = norm(parent)
  const c = norm(child)
  return c === p || c.startsWith(`${p}${process.platform === 'win32' ? '\\' : '/'}`)
}
