import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { connectWindows, windowsProvider } from '../lib/windows-login.js'
import { runAcceptance } from '../lib/acceptance.js'
import { AccountStore } from '../lib/auth.js'
import { GitHubHttp } from '../lib/http.js'

const test = async (label, fn) => { await fn(); console.log('  ok   '+label) }
const secret = 'test-placeholder-never-a-real-token'
const viewer = {login:'demo',id:123,scopes:['repo','workflow']}
let saves = 0, prompts = 0
const provider = {list:async()=>['demo'], approve:async()=>{prompts++;return true},get:async()=>secret}
const setup = {provider,verify:async token=>{assert.equal(token,secret);return viewer},save:async()=>{saves++}}
await test('concurrent logins share a single local confirmation',async()=>{
  const [a,b]=await Promise.all([connectWindows(setup),connectWindows(setup)])
  assert.equal(a.status,'stored');assert.equal(a,b);assert.equal(prompts,1);assert.equal(saves,1)
  assert.ok(!JSON.stringify(a).includes(secret))
})
await test('multiple logins require an explicit selection',async()=>{
  const result=await connectWindows({...setup,provider:{...provider,list:async()=>['demo','work']}})
  assert.equal(result.status,'choose-account')
})
await test('unexpected account is refused',async()=>{
  assert.equal((await connectWindows({...setup,verify:async()=>({...viewer,login:'other'})})).status,'account-mismatch')
})
await test('cancellation never retrieves a credential',async()=>{
  let reads=0
  const result=await connectWindows({...setup,provider:{...provider,approve:async()=>false,get:async()=>{reads++}}})
  assert.equal(result.status,'cancelled');assert.equal(reads,0)
})
await test('GCM browser flow uses no device-code option',async()=>{
  const calls=[]
  const gcm=windowsProvider('mock',async(file,args,opts)=>{
    calls.push(args)
    if(args[1]==='list')return calls.length===1?'':'demo\r\n'
    if(args[0]==='get'){assert.equal(opts.input,'protocol=https\nhost=github.com\nusername=demo\n\n');return 'username=demo\r\npassword='+secret+'\r\n'}
    return ''
  })
  const result=await connectWindows({...setup,provider:gcm})
  assert.equal(result.status,'stored')
  assert.deepEqual(calls[1],['github','login','--browser','--force'])
})
await test('permission mismatch stops before saving',async()=>{
  assert.equal((await connectWindows({...setup,required:['admin:org']})).status,'insufficient-scopes')
})
await test('invalid login is rejected',async()=>{
  assert.equal((await connectWindows({...setup,login:'abc\nx'})).status,'invalid-login')
})
await test('GCM reference survives restart without storing a token',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dsh-gcm-'))
  try{
    const records=new Map()
    const db={modifyRecord:async(k,fn)=>records.set(k,await fn()),readRecord:async k=>records.get(k),deleteRecord:async k=>records.delete(k)}
    const opts={indexPath:join(root,'index.json')}
    await new AccountStore(db,opts).store({...viewer,provider:'gcm',token:secret})
    const store=new AccountStore(db,opts)
    assert.equal(await store.present('demo'),true)
    assert.ok(!JSON.stringify([...records.values()]).includes(secret))
    assert.ok(!(await readFile(opts.indexPath,'utf8')).includes(secret))
    await store.forget('demo')
    assert.equal(await store.present('demo'),false)
  } finally { await rm(root,{recursive:true,force:true}) }
})
await test('separate pipe only, fixed test script, sanitized output',async()=>{
  const result=await runAcceptance({login:'demo',token:secret},undefined,(_file,args,opts)=>{
    assert.ok(!JSON.stringify([args,opts.env]).includes(secret))
    assert.equal(args[1],'--host-pipe')
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
    child.stdin.on('data',data=>{
      assert.equal(JSON.parse(data).token,secret)
      child.stdout.write(secret+'\nDSH_RESULT '+JSON.stringify({repository:'demo/dsh-e2e-1234abcd',counts:{PASS:3,FAIL:0,SKIP:1,BLOCKED:0,UNTESTED:0}})+'\n')
      child.emit('close',0)
    })
    return child
  })
  assert.equal(result.status,'partial')
  assert.ok(!JSON.stringify(result).includes(secret))
})
await test('authenticated requests reject unrelated sites',async()=>{
  await assert.rejects(new GitHubHttp({token:secret}).request('GET','https://example.invalid/'),/cross-origin/)
})

await test('binary release payload preserves raw bytes and content type',async()=>{
  const {createServer}=await import('node:http')
  const bytes=Buffer.from([0,255,100,128])
  let received, type
  const server=createServer(async(req,res)=>{
    const chunks=[]
    for await(const chunk of req) chunks.push(chunk)
    received=Buffer.concat(chunks)
    type=req.headers['content-type']
    res.end('{}')
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  try {
    const client=new GitHubHttp({baseUrl:'http://127.0.0.1:'+server.address().port})
    await client.request('POST','/asset',{body:bytes,headers:{'content-type':'application/octet-stream'}})
    assert.deepEqual(received,bytes)
    assert.equal(type,'application/octet-stream')
  } finally { server.close() }
})
