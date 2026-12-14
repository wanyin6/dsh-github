/**
 * Opening a browser, from a process that may not have one.
 *
 * Two responsibilities, and both are security-relevant:
 *
 *  1. **Decide whether there is a browser at all.** A desktop session can open a
 *     URL; a remote server, a container, or a headless CI runner cannot, and
 *     pretending otherwise leaves the operator waiting for a window that will
 *     never appear. The answer is observed, not assumed: the platform's opener is
 *     located on disk, and desktop-session evidence is read from the environment.
 *  2. **Refuse to open anything that is not GitHub.** A verification URL arrives
 *     from a network response, so it is untrusted input. Only the documented
 *     GitHub hosts, or a host the operator configured for GitHub Enterprise, will
 *     ever reach a browser. This is what stops a compromised or mistyped response
 *     from walking the operator into a phishing page that harvests the code.
 */

import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'

/** Hosts an authorisation page may live on, when nothing else is configured. */
const OFFICIAL_HOSTS = new Set(['github.com', 'www.github.com'])

/** The only paths a device-flow URL may point at on an official host. */
const OFFICIAL_PATHS = ['/login/device', '/login/oauth/authorize']

/**
 * Whether this process has a desktop session to open a window in.
 *
 * The checks are the ones `gh` and every CLI browser-opener use, plus one Windows
 * case that matters here: a process started by a service has no interactive
 * window station even though `SESSIONNAME` is set, so the session name is only
 * trusted when it names a real interactive session.
 */
export function desktopSession() {
  if (process.platform === 'win32') {
    const sessionName = process.env.SESSIONNAME
    // "Console" is the physical session; "RDP-Tcp#n" is a remote desktop, which is
    // still interactive. "Services" and an unset value are not.
    const interactive = typeof sessionName === 'string' && sessionName !== '' && !/^services$/i.test(sessionName)
    return { available: interactive, kind: interactive ? `windows:${sessionName}` : 'windows:no-interactive-session', reason: interactive ? null : 'this process is not attached to an interactive Windows session' }
  }
  if (process.platform === 'darwin') {
    return { available: true, kind: 'macos', reason: null }
  }
  // A Linux-family host needs both an X11/Wayland display and a graphical session,
  // which is exactly what DISPLAY or WAYLAND_DISPLAY reports. A server with ssh
  // sets neither.
  const display = process.env.DISPLAY
  const wayland = process.env.WAYLAND_DISPLAY
  const hasDisplay = (typeof display === 'string' && display !== '') || (typeof wayland === 'string' && wayland !== '')
  return {
    available: hasDisplay,
    kind: hasDisplay ? `linux:${wayland ? `wayland:${wayland}` : `x11:${display}`}` : 'linux:no-display',
    reason: hasDisplay ? null : 'no DISPLAY or WAYLAND_DISPLAY, so this host has no graphical session',
  }
}

/**
 * Locate the command that opens a URL, or null when none exists.
 *
 * Finding the program is part of deciding, because a desktop session without an
 * opener still cannot open a window.
 */
export function findOpener() {
  if (process.platform === 'win32') {
    // `rundll32 url.dll,FileProtocolHandler` is present on every Windows install
    // and needs no shell. It is preferred over `cmd /c start`, which would put the
    // URL through a command processor.
    const rundll32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe')
    if (existsSync(rundll32)) return { command: rundll32, args: ['url.dll,FileProtocolHandler'], shellFree: true }
    return { command: 'explorer.exe', args: [], shellFree: true }
  }
  if (process.platform === 'darwin') return { command: 'open', args: [], shellFree: true }
  for (const candidate of ['xdg-open', 'gio', 'sensible-browser', 'x-www-browser']) {
    const located = which(candidate)
    if (located !== null) {
      return candidate === 'gio' ? { command: located, args: ['open'], shellFree: true } : { command: located, args: [], shellFree: true }
    }
  }
  return null
}

/** Resolve a command on PATH without a shell. */
function which(name) {
  const pathVar = process.env.PATH ?? ''
  const separator = process.platform === 'win32' ? ';' : ':'
  for (const dir of pathVar.split(separator)) {
    if (dir.trim() === '') continue
    const candidate = join(dir.trim(), name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Validate an authorisation URL before it can reach a browser.
 *
 * @param {string} url the URL from a network response
 * @param {{host?: string, trustedHosts?: string[]}} options
 * @returns {{ok: boolean, url: string|null, host: string|null, reason: string|null}}
 */
export function validateAuthUrl(url, options = {}) {
  const text = String(url ?? '').trim()
  if (text === '') return { ok: false, url: null, host: null, reason: 'the verification URL was empty' }

  let parsed
  try {
    parsed = new URL(text)
  } catch {
    return { ok: false, url: null, host: null, reason: 'the verification URL was not a valid URL' }
  }

  // HTTPS only. A plain-http authorisation page would let the code cross the wire
  // in clear text.
  if (parsed.protocol !== 'https:') {
    return { ok: false, url: null, host: parsed.hostname, reason: `the verification URL used ${parsed.protocol}, which is not https` }
  }

  const host = parsed.hostname.toLowerCase()
  const trusted = Array.isArray(options.trustedHosts) ? options.trustedHosts.map((entry) => String(entry).toLowerCase()) : []
  const allowed = new Set([...OFFICIAL_HOSTS, ...trusted])
  if (!allowed.has(host)) {
    return {
      ok: false,
      url: null,
      host,
      reason: `refusing to open ${host}: it is not github.com and not in the trusted host list`,
    }
  }

  // An official host must also be on an authorisation path, so a redirect to an
  // arbitrary github.com page is not accepted as an authorisation URL.
  const isOfficial = OFFICIAL_HOSTS.has(host)
  if (isOfficial && !OFFICIAL_PATHS.some((path) => parsed.pathname === path || parsed.pathname.startsWith(`${path}/`))) {
    return {
      ok: false,
      url: null,
      host,
      reason: `refusing to open ${parsed.pathname} on ${host}: not an authorisation path`,
    }
  }

  // A configured Enterprise host is trusted for any path, because its deployment
  // layout is not ours to assume.
  return { ok: true, url: parsed.toString(), host, reason: null, official: isOfficial }
}

/**
 * Open a URL in the default browser.
 *
 * The URL is passed as an argv element, never through a shell, so nothing in it
 * can become shell syntax. The child is detached and unref'd so a browser that
 * stays open does not hold the Host process.
 *
 * @param {string} url already validated by `validateAuthUrl`
 * @param {{host?: string, trustedHosts?: string[]}} options
 */
export async function openInBrowser(url, options = {}) {
  const verdict = validateAuthUrl(url, options)
  if (verdict.ok !== true) {
    return { opened: false, ...verdict, note: 'the URL was not opened' }
  }

  const session = options.session ?? desktopSession()
  if (session.available !== true) {
    return {
      opened: false,
      url: verdict.url,
      host: verdict.host,
      reason: session.reason,
      kind: session.kind,
      fallback: 'manual',
      note: 'this host has no desktop session, so the URL is shown for manual opening',
    }
  }

  const opener = findOpener()
  if (opener === null) {
    return {
      opened: false,
      url: verdict.url,
      host: verdict.host,
      reason: 'no URL opener was found on this host',
      kind: session.kind,
      fallback: 'manual',
      note: 'the URL is shown for manual opening',
    }
  }

  try {
    const child = spawn(opener.command, [...opener.args, verdict.url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    })
    // A spawn error is delivered asynchronously; capture it so a failure to launch
    // is reported instead of looking like a success.
    const spawnError = await new Promise((resolveSpawn) => {
      let settled = false
      child.once('error', (error) => {
        if (settled) return
        settled = true
        resolveSpawn(error)
      })
      child.once('spawn', () => {
        if (settled) return
        settled = true
        resolveSpawn(null)
      })
      setTimeout(() => {
        if (settled) return
        settled = true
        resolveSpawn(null)
      }, 3000)
    })
    if (spawnError !== null) {
      return {
        opened: false,
        url: verdict.url,
        host: verdict.host,
        reason: `the opener failed to start: ${spawnError.code ?? spawnError.message}`,
        opener: opener.command,
        fallback: 'manual',
      }
    }
    child.unref()
    return {
      opened: true,
      url: verdict.url,
      host: verdict.host,
      opener: opener.command,
      kind: session.kind,
      note: 'the default browser was asked to open the authorisation page',
    }
  } catch (error) {
    return {
      opened: false,
      url: verdict.url,
      host: verdict.host,
      reason: `the opener threw: ${error?.message ?? String(error)}`,
      fallback: 'manual',
    }
  }
}

/**
 * Copy text to the clipboard, for the local-interface affordance.
 *
 * Best effort by design: a headless host has no clipboard, and that is not a
 * failure of the login. The code is always also shown as text.
 */
export async function copyToClipboard(text, options = {}) {
  const attempts = options.attempts ?? (
    process.platform === 'win32'
      ? [{ command: 'clip.exe', args: [] }]
      : process.platform === 'darwin'
        ? [{ command: 'pbcopy', args: [] }]
        : [
            { command: 'wl-copy', args: [] },
            { command: 'xclip', args: ['-selection', 'clipboard'] },
            { command: 'xsel', args: ['--clipboard', '--input'] },
          ]

  )
  for (const attempt of attempts) {
    const located = attempt.command.endsWith('.exe') ? which(attempt.command) : which(attempt.command)
    if (located === null) continue
    try {
      const result = await new Promise((resolveCopy) => {
        const child = spawn(located, attempt.args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, shell: false })
        child.on('error', () => resolveCopy(false))
        child.on('close', (code) => resolveCopy(code === 0))
        child.stdin.end(String(text))
      })
      if (result === true) return { copied: true, via: attempt.command }
    } catch {
      continue
    }
  }
  return { copied: false, via: null, reason: 'no clipboard tool is available on this host' }
}

/**
 * Describe the host so a login can explain what it will do.
 */
export function describeHost(options = {}) {
  const session = desktopSession()
  const opener = session.available ? findOpener() : null
  const trustedHosts = Array.isArray(options.trustedHosts) ? options.trustedHosts : []
  return {
    platform: process.platform,
    desktop: session.available,
    sessionKind: session.kind,
    sessionReason: session.reason,
    opener: opener === null ? null : opener.command,
    canOpenBrowser: session.available === true && opener !== null,
    strategy: session.available === true && opener !== null ? 'open-browser' : 'manual-link',
    trustedHosts,
    allowedHosts: [...OFFICIAL_HOSTS, ...trustedHosts],
    allowedPathsOnOfficial: OFFICIAL_PATHS,
    note:
      session.available === true && opener !== null
        ? 'the authorisation page will open in the default browser, and the code is also shown here in case the window does not appear'
        : 'this host cannot open a browser, so the authorisation URL and code are shown for manual use',
  }
}