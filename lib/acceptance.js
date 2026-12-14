import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

// No arbitrary program, arguments or output. A live run is never started by login.
export function runAcceptance(account, signal, launch = spawn) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(PATH|SystemRoot|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|HTTPS_PROXY|HTTP_PROXY|NO_PROXY|ProgramFiles|ProgramFiles\(x86\)|ComSpec|PATHEXT|LANG)$/i.test(k)))
  const file = fileURLToPath(new URL('../scripts/test-e2e.mjs',import.meta.url))
  return new Promise(resolve => {
    const child = launch(process.execPath,[file,'--host-pipe'],{stdio:['pipe','pipe','ignore'],
      env,cwd:tmpdir(),signal,timeout:900000,windowsHide:true})
    let tail = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',chunk=>{ tail = (tail + chunk).slice(-4096) })
    child.on('error',()=>resolve({ok:false,status:'interrupted'}))
    child.on('close',code=>{
      try {
        const line = tail.split(/\r?\n/).findLast(s=>s.startsWith('DSH_RESULT '))
        const {counts,repository} = JSON.parse(line.slice(11))
        const result = {}
        for (const key of ['PASS','FAIL','SKIP','BLOCKED','UNTESTED']) {
          if (!Number.isSafeInteger(counts[key]) || counts[key]<0) throw new Error()
          result[key] = counts[key]
        }
        if (!repository || repository.split('/')[0] !== account.login || !/^[a-zA-Z0-9-]+\/dsh-e2e-[a-f0-9]{8}$/.test(repository)) throw new Error()
        const passed = code===0 && !result.FAIL && result.PASS>0
        resolve({ok:passed,status:!passed?'failed':(result.BLOCKED || result.SKIP || result.UNTESTED)?'partial':'passed',counts:result,repository})
      } catch { resolve({ok:false,status:'incomplete',reason:'检查账号授权、repo 与 workflow 权限和网络。未获得完整报告，请先检查是否已创建测试仓。'}) }
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(JSON.stringify({login:account.login,token:account.token}))
  })
}
