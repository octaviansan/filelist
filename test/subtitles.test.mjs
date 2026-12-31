import test from 'node:test'
import assert from 'node:assert/strict'
import {createSubtitleLookup, inspectTracks, reportedTracks, subtitleLabel} from '../src/subtitles.mjs'

const label='Embedded subs 🇷🇴 RO · 🇬🇧 EN'
test('only explicit embedded tracks count, Romanian first, unknown and absent are distinct',()=>{
  assert.equal(subtitleLabel(reportedTracks({name:'Film.RO.SUBS',subtitles:['ro.srt'],audio:['eng']})),'')
  assert.equal(subtitleLabel(reportedTracks({streams:[
    {codec_type:'audio',tags:{language:'fra'}},{codec_type:'subtitle',tags:{language:'eng'}},
    {type:'subtitle',language:'deu',external:true},{type:'text',language:'ron'},
    {type:'subtitle',language:'rum'}]})),label)
  assert.equal(subtitleLabel(reportedTracks({mediainfo:'Audio\nLanguage : German\n\nText #1\nLanguage : English\n\nText #2\nLanguage : Romanian'})),label)
  assert.equal(subtitleLabel(['und']),'Embedded subs (language unknown)')
  assert.equal(subtitleLabel([]),'No embedded subs')
  assert.equal(subtitleLabel(null),'')
})

function ebml(id,...parts) {
  const b=Buffer.concat(parts)
  return Buffer.concat([Buffer.from(id,'hex'),Buffer.from([128+b.length]),b])
}
const track=(type,lang)=>ebml('ae',ebml('83',Buffer.from([type])),ebml('22b59c',Buffer.from(lang)))
const mkv=(...tracks)=>Buffer.concat([ebml('1a45dfa3'),ebml('18538067',ebml('1654ae6b',track(1,'und'),track(2,'fra'),...tracks))])
const video=mkv(track(17,'eng'),track(17,'ron'))
test('Matroska tracks ignore audio and reject a partial header',async()=>{
  for(const [bytes,expected] of [[video,label],[mkv(),'No embedded subs'],[video.subarray(0,-1),'']]){
    assert.equal(subtitleLabel(await inspectTracks(bytes.length,()=>bytes)),expected)
  }
})

test('MP4 skips the media payload and reads subtitle language in a trailing moov',async()=>{
  function box(type,...parts){
    const header=Buffer.alloc(8)
    header.write(type,4)
    const b=Buffer.concat([header,...parts])
    b.writeUInt32BE(b.length)
    return b
  }
  function trak(type,lang){
    const h=Buffer.alloc(12), m=Buffer.alloc(24)
    h.write(type,8)
    m.writeUInt16BE([...lang].reduce((n,c)=>n*32+c.charCodeAt(0)-96,0),20)
    return box('trak',box('mdia',box('mdhd',m),box('hdlr',h)))
  }
  const bytes=Buffer.concat([box('ftyp',Buffer.alloc(8)),box('mdat',Buffer.alloc(300000)),
    box('moov',trak('vide','und'),trak('soun','fra'),trak('sbtl','eng'),trak('subt','ron'))])
  const calls=[]
  const result=await inspectTracks(bytes.length,(a,b)=>{calls.push([a,b]);return bytes.subarray(a,b+1)})
  assert.equal(subtitleLabel(result),label)
  assert.equal(calls.length,2)
  assert(calls[1][0]>300000)
})

const hash='a'.repeat(40)
function fixture(mode) {
  const calls=[]
  const request=async (href,options)=>{
    const url=new URL(href)
    const route=url.pathname.split('/').pop()
    calls.push({url,route,options})
    if(route==='mylist')return Response.json({data:mode==='missing'?[]:[{hash,id:7}]})
    if(route==='myitem')return Response.json({data:{id:7,hash:mode==='mismatch'?'b'.repeat(40):hash,
      files:[{id:1,name:'First.mkv',embedded_subtitles:['fr']},{id:2,name:'Second.mkv',size:video.length}]}})
    if(route==='requestdl')return Response.redirect('https://edge.tb-cdn.earth/movie?token=private',307)
    if(route==='movie'){
      if(mode==='redirect')return Response.redirect('https://other.invalid/file',307)
      if(mode==='full')return new Response(video)
      return new Response(video,{status:206,headers:{'Content-Range':'bytes 0-'+(video.length-1)+'/'+video.length}})
    }
    throw Error()
  }
  const lookup=createSubtitleLookup(mode==='disabled'?null:'private',request,url=>url)
  async function run(slot=1) {
    const row={hash,slot,pick:files=>files[slot]}
    await lookup.annotate([row])
    return row.label
  }
  return {calls,run}
}
test('only inspect the chosen file, isolate episode cache and keep auth off the CDN',async()=>{
  const {calls,run}=fixture()
  assert.equal(await run(),label)
  assert.equal(await run(),label)
  assert.equal(await run(0),'Embedded subs 🇫🇷 FR')
  assert.deepEqual(calls.map(c=>c.route),['mylist','myitem','requestdl','movie','myitem'])
  assert(calls.every(c=>c.options.method==='GET' && c.options.redirect==='manual'))
  assert.equal(calls[2].url.searchParams.get('file_id'),'2')
  assert.deepEqual(calls[3].options.headers,{Range:'bytes=0-'+(video.length-1),'Accept-Encoding':'identity'})
})
test('unavailable, untrusted or non-range responses leave the card unchanged',async()=>{
  for(const mode of ['disabled','missing','mismatch','full','redirect']){
    const {calls,run}=fixture(mode)
    assert(!await run())
    assert.equal(calls.length,{disabled:0,missing:1,mismatch:2,full:4,redirect:4}[mode])
    assert(!calls.some(c=>c.url.hostname==='other.invalid'))
  }
})
