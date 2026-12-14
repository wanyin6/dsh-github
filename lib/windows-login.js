// Native Git Credential Manager (GCM) for github.com. The plugin persists a
// provider reference, never a copy of the Windows credential.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'

const validLogin = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(s)
const same = (a,b) => a.toLowerCase() === b.toLowerCase()
export function locateGcm() {
  if (process.platform !== 'win32') return null
  const roots = [process.env.ProgramFiles, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,'Programs')]
  const candidates = roots.filter(Boolean).map(p => join(p,'Git','mingw64','bin','git-credential-manager.exe'))
  for (const dir of (process.env.PATH ?? '').split(';')) {
    if (isAbsolute(dir) && /[\\/]Git[\\/](cmd|bin)$/i.test(dir))
      candidates.push(join(dirname(dir),'mingw64','bin','git-credential-manager.exe'))
  }
  return candidates.find(existsSync) ?? null
}

function run(file, args, { input = '', signal, interactive = false, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      cwd: homedir(), windowsHide: true, signal, shell: false,
      timeout: interactive ? 180000 : 15000, maxBuffer: 65536,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(SystemRoot|windir|ComSpec|PATH|PATHEXT|ProgramFiles(?:\(x86\))?|ProgramW6432|USERPROFILE|USERNAME|USERDOMAIN|LOCALAPPDATA|APPDATA|PROGRAMDATA|HOME|HOMEDRIVE|HOMEPATH|TEMP|TMP|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key))),
        GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE: interactive ? 'always' : 'never',
        GIT_TRACE:'0', GCM_TRACE:'0', GCM_TRACE_SECRETS:'0', ...env },
    }, (err, stdout) => {
      if (err) reject(new Error(signal?.aborted ? '登录已取消' : 'Git Credential Manager 操作取消、超时或不可用'))
      else resolve(stdout)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

export function windowsProvider(file = locateGcm(), invoke = run) {
  if (!file) return null
  const list = async signal => (await invoke(file,['github','list'],{signal}))
    .split(/\r?\n/).map(s => s.trim()).filter(validLogin)
  return {
    list,
    async approve(login,signal) {
      if (!validLogin(login)) return false
      const ps = join(process.env.SystemRoot ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
      const prompt = "$s=New-Object -ComObject WScript.Shell; $s.Popup(('允许 DSH 使用 Windows 已登录的 GitHub 账号 ' + $env:DSH_SELECTED_LOGIN + ' 吗？应用将沿用该账号的 Git 授权，可能包含私有仓库读写及工作流权限。'),120,'DSH · GitHub',292)"
      return (await invoke(ps,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',prompt],
        {signal,interactive:true,env:{DSH_SELECTED_LOGIN:login}})).trim() === '6'
    },
    async authorize(login, signal) {
      const args = ['github','login','--browser','--force']
      if (login) args.push('--username',login)
      await invoke(file,args,{signal,interactive:true})
    },
    async get(login,signal) {
      if (!validLogin(login)) throw new Error('无效的 GitHub 账号')
      const output = await invoke(file,['get'],{signal,input:'protocol=https\nhost=github.com\nusername='+login+'\n\n'})
      const token = /^password=([^\r\n]+)$/m.exec(output)?.[1]
      const user = /^username=([^\r\n]+)$/m.exec(output)?.[1]
      if (!token || (user && !same(user,login))) throw new Error('请重新连接 Windows 中的 GitHub 账号')
      return token
    }
  }
}

let current = null
export function connectWindows(opts) {
  const wanted = opts.login || ''
  if (wanted && !validLogin(wanted)) return Promise.resolve({ok:false,status:'invalid-login'})
  const key = JSON.stringify([wanted.toLowerCase(),!!opts.force,opts.required])
  if (current) return current.key === key ? current.promise : Promise.resolve({ok:false,status:'login-in-progress'})
  const promise = connect(opts).catch(() => ({ok:false,status:opts.signal?.aborted?'cancelled':'unavailable',
    reason:'Windows 登录未完成。请检查 Git Credential Manager、网络及账号状态。未切换到设备码。'}))
    .finally(() => { current = null })
  current = { key, promise }
  return promise
}

async function connect({provider,login,force,signal,verify,save,required=[]}) {
  if (!provider) return {ok:false,status:'unavailable',reason:'请安装带 Git Credential Manager 的 Git for Windows，或手动选择 device 模式。'}
  const users = await provider.list(signal)
  let chosen = login ? users.find(s=>same(s,login)) : users.length===1 ? users[0] : null
  if (!login && users.length > 1) return {ok:false,status:'choose-account',accounts:users}
  if (chosen && !force) {
    if (!await provider.approve(chosen,signal)) return {ok:false,status:'cancelled'}
  } else {
    await provider.authorize(login || chosen,signal)
    const next = await provider.list(signal)
    const target = login || chosen
    chosen = target ? next.find(s=>same(s,target)) : next.length===1 ? next[0] : null
    if (!chosen) return {ok:false,status:'choose-account',accounts:next}
  }
  signal?.throwIfAborted()
  const viewer = await verify(await provider.get(chosen,signal))
  if (!same(viewer.login,chosen)) return {ok:false,status:'account-mismatch'}
  const missing = required.filter(s=>!viewer.scopes.includes(s))
  if (missing.length) return {ok:false,status:'insufficient-scopes',missing,scopes:viewer.scopes,
    reason:'GCM 权限由 GitHub 管理。需要自定义权限时请明确选择 device。'}
  signal?.throwIfAborted()
  await save(viewer)
  return {ok:true,status:'stored',provider:'gcm',login:viewer.login,scopes:viewer.scopes,
    message:'GitHub 已连接，以后将复用 Windows 登录。'}
}
