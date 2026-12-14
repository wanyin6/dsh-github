// Use the host's configured proxy on modern Node without changing global fetch
// for other DSH plugins. Preserve TLS verification and never forward credentials
// across origins when following GitHub download redirects.
import { Agent, request } from 'node:https'
import { Readable } from 'node:stream'

const [major,minor] = process.versions.node.split('.').map(Number)
const supported = major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21)
const agent = supported && (process.env.https_proxy || process.env.HTTPS_PROXY)
  ? new Agent({keepAlive:true,proxyEnv:process.env}) : null

export async function githubFetch(input, init = {}, depth = 0) {
  const url = new URL(input)
  if (!agent || url.protocol !== 'https:' ||
      !['github.com','api.github.com','uploads.github.com'].includes(url.hostname))
    return fetch(input,init)
  const headers = new Headers(init.headers)
  if (init.body != null) headers.set('content-length', String(Buffer.byteLength(init.body)))
  const res = await new Promise((resolve,reject)=>{
    const req = request(url,{agent,method:init.method || 'GET',headers:Object.fromEntries(headers),signal:init.signal},resolve)
    req.once('error',reject)
    req.end(init.body)
  })
  const status = res.statusCode
  if ([301,302,303,307,308].includes(status) && res.headers.location && init.redirect !== 'manual') {
    res.resume()
    const target = new URL(res.headers.location,url)
    if (depth >= 5 || target.protocol !== 'https:' || target.username || target.password ||
        !['GET','HEAD'].includes(init.method || 'GET')) throw new Error('Unexpected GitHub redirect')
    if (target.origin !== url.origin) {
      headers.delete('authorization')
      headers.delete('cookie')
      headers.delete('proxy-authorization')
    }
    return githubFetch(target,{...init,headers},depth+1)
  }
  const empty = init.method === 'HEAD' || [204,205,304].includes(status)
  if (empty) res.resume()
  return new Response(empty ? null : Readable.toWeb(res),{status,headers:res.headers})
}
