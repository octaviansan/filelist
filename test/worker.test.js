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

test('season pack cards show the selected file’s embedded languages only', async () => {
  const {createAddon} = await import('../src/addon.js')
  const {createTorbox} = await import('../src/torbox.js')
  const hash='a'.repeat(40)
  const files=[1,2].map(n=>({name:'Example.S01E0'+n+'.mkv',length:300}))
  const client={
    search:async()=>[{id:1,name:'Example.S01',type:'series',tracks:['deu']}],
    metadata:async()=>({infoHash:hash,files})
  }
  const box=createTorbox({TORBOX_API_KEY:'fake',WORKER_MODE:true},async url=>{
    if(!String(url).includes('/checkcached'))throw Error()
    return Response.json({success:true,data:[{hash,files:files.map((f,i)=>({
      name:f.name,size:f.length,embeddedSubtitles:[i?'ron':'fra']
    }))}]})
  })
  const addon=createAddon(client,{},box)
  const {streams}=await addon.resource('stream','series','tt1234567:1:2',new URLSearchParams(),false,'https://worker.example')
  assert.match(streams[0].description,/Cached on TorBox\nEmbedded subs 🇷🇴 RO\nExample.S01/)
  assert.doesNotMatch(streams[0].description,/FR|DE/)
  assert.equal(streams[0].behaviorHints.filename,files[1].name)
})
