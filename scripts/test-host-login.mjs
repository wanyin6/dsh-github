// Run in its own process. No native executable or external endpoint is invoked.
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

const root=await mkdtemp(join(tmpdir(),'dsh-mock-host-'))
process.env.DSH_HOME=root
delete process.env.HTTPS_PROXY
delete process.env.https_proxy
const records=new Map()
const fake='not-a-real-credential'
let confirms=0
let lookups=0
const provider={
  async modifyRecord(k,fn){records.set(k,await fn(records.get(k)))},
  async readRecord(k){return records.get(k)},
  async deleteRecord(k){records.delete(k)}
}

try {
  if(process.platform !== 'win32') {
    console.log('SKIP Windows host integration on non-Windows')
  } else {
    process.env.ProgramFiles=root
    const bin=join(root,'Git','mingw64','bin')
    await mkdir(bin,{recursive:true})
    await writeFile(join(bin,'git-credential-manager.exe'),'')
    cp.execFile=(file,args,options,cb)=>{
      let out
      if(args[1]==='list') out='demo\r\n'
      else if(file.endsWith('powershell.exe')) { confirms++;out='6\r\n' }
      else if(args[0]==='get'){lookups++;out='username=demo\r\npassword='+fake+'\r\n'}
      else throw new Error('Unexpected executable')
      const stdin=new PassThrough()
      stdin.on('finish',()=>cb(null,out))
      stdin.resume()
      return {stdin}
    }
    syncBuiltinESMExports()
    globalThis.fetch=async (url,init)=>{
      assert.equal(String(url),'https://api.github.com/user')
      assert.equal(init.headers.authorization,'Bearer '+fake)
      return Response.json({login:'demo',id:10},{headers:{'x-oauth-scopes':'repo, workflow'}})
    }
    const {apply}=await import('../index.js')
    function load(){
      const tools=new Map()
      apply({get:()=>provider,effect:fn=>fn(),tools:{register:def=>{tools.set(def.name,def);return ()=>{}}},
        systemPrompt:{section:()=>()=>{},context:()=>()=>{}}},{})
      return tools
    }
    const first=await load().get('github_account_login').execute({}, {})
    assert.equal(first.status,'stored',JSON.stringify(first))
    assert.equal(first.provider,'gcm')
    console.log('  ok   first call uses GCM instead of device activation')
    const next=load()
    const reused=await next.get('github_account_login').execute({}, {})
    assert.equal(reused.status,'reused')
    assert.equal(lookups,2)
    assert.equal(confirms,1)
    console.log('  ok   after reload login requires no further confirmation')
    assert.ok(!JSON.stringify([first,reused,...records.values()]).includes(fake))
    console.log('  ok   fake credential not persisted or exposed by either call')
    const status=await next.get('github_credentials_handoff').execute({}, {})
    assert.equal(status.writesTokenFile,false)
    console.log('  ok   ordinary sign-in does not launch live acceptance')
  }
} finally { await rm(root,{recursive:true,force:true}) }
