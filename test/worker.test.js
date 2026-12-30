import test from 'node:test'
import assert from 'node:assert/strict'
import {createHandler} from '../src/routes.js'
import {respond} from '../adapter.mjs'

test('Worker serves setup, requires a token and preserves the private manifest path', async () => {
  const origin = 'https://worker.example'
  const token = 'z'.repeat(40)
  const env = {PUBLIC_URL:origin,ADDON_TOKEN:token,FILELIST_USERNAME:'fixture',FILELIST_PASSKEY:'fixture-passkey',TORBOX_API_KEY:'test-key'}
  const handler = createHandler(env,async url => url.hostname==='filelist.io'
    ? Response.json([{id:1,name:'Example'}]) : Response.json({success:true}),
    Buffer.from('setup'),Buffer.from('script'))
  const get = (path,init) => respond(handler,new Request(origin+path,init))
  assert.equal(await (await get('/')).text(),'setup')
  assert.equal(await (await get('/setup.js')).text(),'script')
  assert.equal((await get('/check',{method:'POST'})).status,401)
  const check = await get('/check',{method:'POST',headers:{Authorization:'Bearer '+token}})
  const {path,torbox} = await check.json()
  assert.equal(torbox,'ok')
  assert(!path.includes(token))
  assert.equal((await (await get(path)).json()).id,'ro.filelist.personal')
  assert.equal((await get(path,{method:'OPTIONS'})).status,204)
  assert.equal((await get(path,{method:'HEAD'})).body,null)
})
