// Display only embedded tracks. Never infer them from names, audio or sidecars.
const languages = new Map()
for (const row of [
  'ro RO ron rum romanian română', 'en GB eng english', 'fr FR fra fre french', 'de DE ger deu german',
  'es ES spa spanish', 'it IT ita italian', 'pt PT por portuguese', 'ko KR kor korean', 'ja JP jpn japanese',
  'zh CN chi zho cmn chinese', 'yue HK cantonese', 'hu HU hun hungarian', 'bg BG bul bulgarian',
  'ru RU rus russian','uk UA ukr ukrainian','tr TR tur turkish','el GR ell gre greek','pl PL pol polish',
  'cs CZ ces cze czech','sk SK slk slo slovak','sl SI slv slovenian','hr HR hrv croatian','sr RS srp serbian',
  'bs BA bos bosnian','nl NL nld dut dutch','sv SE swe swedish','no NO nor nob nno nb nn norwegian',
  'da DK dan danish','fi FI fin finnish','is IS isl ice icelandic','et EE est estonian','lv LV lav latvian',
  'lt LT lit lithuanian','ar SA ara arabic','he IL heb hebrew','hi IN hin hindi','id ID ind indonesian',
  'th TH tha thai','vi VN vie vietnamese','ms MY msa may malay','fa IR fas per persian','bn BD ben bengali',
  'ta IN tam tamil','te IN tel telugu','ml IN mal malayalam','ur PK urd urdu','ca ES cat catalan',
  'mk MK mkd mac macedonian','sq AL sqi alb albanian','fil PH tl tgl filipino','ka GE kat geo georgian',
  'az AZ aze azerbaijani','eu ES eus baq basque','gl ES glg galician','cy GB cym wel welsh',
  'ga IE gle irish','af ZA afr afrikaans','sw KE swa swahili','be BY bel belarusian','hy AM hye arm armenian'
]) {
  const [code, country, ...names] = row.split(' ')
  for (const n of [code,...names]) languages.set(n,[code,country])
}

export function subtitleLabel(tracks) {
  if (!Array.isArray(tracks)) return ''
  if (!tracks.length) return 'No embedded subs'
  const labels = new Map()
  for (const name of tracks.slice(0,128)) {
    const [lang,...rest] = String(name ?? '').toLowerCase().trim().split(/[-_]/)
    const pair = languages.get(lang)
    if (!pair) continue
    const [code, country] = pair
    const region = rest.find(x=>/^[a-z]{2}$/.test(x))?.toUpperCase()
    const flag = ['BR','US','TW','HK','MX','CA','GB','PT','ES','AU'].includes(region) ? region : country
    if (!labels.has(code)) labels.set(code, String.fromCodePoint(...[...flag].map(c=>127397+c.charCodeAt(0)))+' '+code.toUpperCase())
  }
  if (!labels.size) return 'Embedded subs (language unknown)'
  const priority = code => code==='ro' ? 0 : code==='en' ? 1 : 2
  const ordered=[...labels].sort(([a],[b])=>priority(a)-priority(b))
  return 'Embedded subs '+ordered.map(([,label])=>label).join(' · ')
}

// Only consume explicit embedded track information or container-specific metadata.
export function reportedTracks(row) {
  if (!row) return null
  let info = row.mediaInfo ?? row.mediainfo ?? row.media_info
  if (typeof info === 'string') {
    if (info.length>65536) return null
    if (/^\s*\{/.test(info)) {
      try { info = JSON.parse(info) } catch { return null }
    } else {
      const blocks=info.replace(/\r/g,'').split(/\n\s*\n/).filter(x=>/^\s*Text(?: #\d+)?\s*\n/i.test(x))
      return blocks.length ? blocks.map(t=>t.match(/^Language\s*:\s*([^\n]+)/im)?.[1]) : null
    }
  }
  const tracks=info?.media?.track ?? info?.tracks ?? info?.streams ?? row.tracks ?? row.streams
  const embedded=row.embeddedSubtitles ?? row.embedded_subtitles
  const subs=Array.isArray(embedded) ? embedded : Array.isArray(tracks) ?
    tracks.filter(t=>/^(subtitle|text|subtitles)$/i.test(t?.['@type'] ?? t?.codec_type ?? t?.type)) : []
  const internal=subs.filter(t=>t && !t.external && !t.url && !t.path && t.embedded!==false)
  return internal.length ? internal.map(t=> typeof t==='string' ? t : t.Language ?? t.language ?? t.tags?.language ?? t.lang) : null
}

// Matroska EBML. Traverse Segment > Tracks > TrackEntry, never the media payload.
function mkv(buf) {
  let budget=3000
  function* elements(start,end) {
    for(let i=start;i<end && i<buf.length;) {
      const idWidth=Math.clz32(buf[i])-23
      if(idWidth>4 || i+idWidth>=buf.length || --budget<0) throw Error()
      const id=buf.readUIntBE(i,idWidth)
      i+=idWidth
      const width=Math.clz32(buf[i])-23
      if(width>8 || i+width>buf.length) throw Error()
      let size=buf[i] & (255 >> width)
      for(let j=1;j<width;j++) size=size*256+buf[i+j]
      i+=width
      if(id===0x18538067) size=Math.min(size,buf.length-i)
      yield {id,start:i,end:i+size}
      i+=size
    }
  }
  for(const segment of elements(0,buf.length)){
    if(segment.id!==0x18538067)continue
    for(const group of elements(segment.start,segment.end)){
      if(group.id!==0x1654ae6b)continue
      if(group.end>segment.end) return null
      const tracks=[]
      let video=false
      for(const entry of elements(group.start,group.end)){
        if(entry.end>group.end)return null
        if(entry.id!==0xae)continue
        let type, language, bcp
        for(const e of elements(entry.start,entry.end)){
          if(e.end>entry.end)return null
          if(e.id===0x83)type=buf.readUIntBE(e.start,e.end-e.start)
          if(e.id===0x22b59c)language=buf.toString('utf8',e.start,e.end)
          if(e.id===0x22b59d)bcp=buf.toString('utf8',e.start,e.end)
        }
        if(type===undefined)return null
        if(type===1)video=true
        if(type===17)tracks.push(bcp ?? language ?? 'und')
      }
      return video ? tracks : null
    }
  }
  return null
}

// MP4 can put moov after a multi-gigabyte mdat. Jump over media and sample tables.
async function mp4(read,size) {
  let budget=512
  async function* boxes(start,end) {
    for(let pos=start;pos+8<=end;){
      if(--budget<0)throw Error()
      const h=await read(pos,Math.min(16,end-pos))
      const code=h.toString('ascii',4,8)
      let n=h.readUInt32BE(0) || end-pos, header=8
      if(n===1){ n=Number(h.readBigUInt64BE(8)); header=16 }
      if(n<header || pos+n>end)throw Error()
      yield {code,start:pos+header,end:pos+n}
      pos+=n
    }
  }
  for await(const movie of boxes(0,size)){
    if(movie.code!=='moov')continue
    const subs=[]
    let video=false
    for await(const track of boxes(movie.start,movie.end)){
      if(track.code!=='trak')continue
      for await(const media of boxes(track.start,track.end)){
        if(media.code!=='mdia')continue
        let handler,language,extended
        for await(const box of boxes(media.start,media.end)){
          if(!['hdlr','mdhd','elng'].includes(box.code))continue
          const data=await read(box.start,Math.min(64,box.end-box.start))
          if(box.code==='hdlr')handler=data.toString('ascii',8,12)
          if(box.code==='elng')extended=data.toString('utf8',4).split('\0')[0]
          if(box.code==='mdhd'){
            const l=data.readUInt16BE(data[0]===1?32:20)
            language=String.fromCharCode(...[10,5,0].map(shift=>96+((l>>shift)&31)))
          }
        }
        if(!handler)return null
        if(handler==='vide')video=true
        if(['sbtl','subt','text','clcp'].includes(handler))subs.push(extended||language||'und')
      }
    }
    return video ? subs : null
  }
  return null
}

// At most four 64 KiB windows per file, including the first one.
export async function inspectTracks(size,range) {
  if (!Number.isSafeInteger(size) || size<16) return null
  let left=4, start=0, buf=Buffer.alloc(0)
  async function read(pos,len) {
    if (pos<start || pos+len>start+buf.length) {
      if (!left-- || pos+len>size) throw Error()
      start=pos
      buf=Buffer.from(await range(pos,Math.min(size-1,pos+65535)))
    }
    if (pos+len>start+buf.length)throw Error()
    return buf.subarray(pos-start,pos-start+len)
  }
  try {
    const head=await read(0,16)
    if(head.readUInt32BE()===0x1a45dfa3)return mkv(buf)
    if(head.toString('ascii',4,8)==='ftyp')return await mp4(read,size)
  } catch {}
  return null
}

const redirects = new Set([301,302,303,307,308])
const cdn = /\.(?:torbox\.app|tb-cdn\.(?:cx|io|pw|sh|st|to|earth))$/i

async function bounded(response,limit) {
  if (Number(response.headers.get('content-length'))>limit) {
    await response.body?.cancel()
    throw Error()
  }
  let length=0
  const chunks=[]
  for await (const chunk of response.body) {
    length+=chunk.byteLength
    if(length>limit)throw Error()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks,length)
}

// A per-addon, memory-only cache. No links, tokens or video bytes are cached.
export function createSubtitleLookup(key, request, validateLink) {
  const cache=new Map()
  let library=new Map(), expires=0

  async function api(route,params,signal) {
    const link=route==='requestdl'
    const query=new URLSearchParams(params)
    if(link) query.set('token',key)
    const response=await request('https://api.torbox.app/v1/api/torrents/'+route+'?'+query,{
      method:'GET',redirect:'manual',signal,cache:'no-store',
      headers:link ? {} : {Authorization:'Bearer '+key,Accept:'application/json'}
    })
    if(link && redirects.has(response.status)) {
      await response.body?.cancel()
      return response.headers.get('location')
    }
    if(!response.ok || !/json/i.test(response.headers.get('content-type')||'')) {
      await response.body?.cancel()
      throw Error()
    }
    const result=JSON.parse((await bounded(response,link?16384:2097152)).toString())
    if(result?.success===false)throw Error()
    return result.data
  }

  async function inspect(candidate,id,signal) {
    const item=await api('myitem',{id,files:true,bypass_cache:true},signal)
    if(String(item?.id)!==String(id) || item.hash?.toLowerCase()!==candidate.hash ||
        !Array.isArray(item.files) || !(item.download_finished || item.download_present ||
        ['cached','completed','uploading'].includes(item.download_state) ||
        (item.download_finished==null && item.download_present==null && !item.download_state)))return null
    const file=candidate.pick(item.files)
    const tracks=reportedTracks(file)
    if(tracks)return tracks
    if(!/^\d+$/.test(file?.id) || !/\.(mkv|webm|mp4|mov|m4v)$/i.test(file.name))return null
    const size=Number(file.size)
    let link=await api('requestdl',{torrent_id:id,file_id:file.id,redirect:true,append_name:true},signal)
    let hops=2
    return inspectTracks(size,async(start,end)=>{
      for(;;) {
        const url=new URL(validateLink(link))
        if(!cdn.test(url.hostname) || url.hostname==='api.torbox.app' || url.protocol!=='https:' ||
            url.port || url.username || url.password)throw Error()
        const res=await request(url.href,{method:'GET',signal,redirect:'manual',cache:'no-store',
          headers:{Range:'bytes='+start+'-'+end,'Accept-Encoding':'identity'}})
        if(redirects.has(res.status) && hops-- > 0) {
          await res.body?.cancel()
          const next=res.headers.get('location')
          if(!next)throw Error()
          link=new URL(next,url).href
          continue
        }
        if(res.status!==206 || res.headers.get('content-range')!=='bytes '+start+'-'+end+'/'+size ||
            (res.headers.get('content-encoding')||'identity')!=='identity') {
          await res.body?.cancel()
          throw Error()
        }
        const bytes=await bounded(res,end-start+1)
        if(bytes.length!==end-start+1)throw Error()
        return bytes
      }
    })
  }

  // Only query files already in this account. Never create a transfer for a label.
  async function annotate(candidates) {
    if(!key)return
    const pending=[]
    for(const c of candidates) {
      if(c.label)continue
      const hit=cache.get(c.hash+'/'+c.slot)
      if(hit?.until>Date.now())c.label=hit.label
      else pending.push(c)
    }
    if(!pending.length)return
    const signal=AbortSignal.timeout(2400)
    if(expires<=Date.now()) {
      try {
        const rows=await api('mylist',{limit:100,files:false,bypass_cache:true},signal)
        if(!Array.isArray(rows))return
        library=new Map(rows.filter(t=>/^[a-f0-9]{40}$/i.test(t?.hash) && /^[1-9]\d*$/.test(t.id))
          .map(t=>[t.hash.toLowerCase(),t.id]))
        expires=Date.now()+90000
      } catch { return }
    }
    await Promise.all(pending.filter(c=>library.has(c.hash)).slice(0,4).map(async c=>{
      try { c.label=subtitleLabel(await inspect(c,library.get(c.hash),signal)) } catch {}
      if(cache.size>=400)cache.delete(cache.keys().next().value)
      cache.set(c.hash+'/'+c.slot,{label:c.label,until:Date.now()+(c.label?21600000:60000)})
    }))
  }
  return {annotate,refresh(){expires=0}}
}
