import { LookupError } from './filelist.js';

const cdn = /\.(?:torbox\.app|tb-cdn\.(?:cx|io|pw|sh|st|to|earth))$/i;
const redirects = new Set([301, 302, 303, 307, 308]);

// Only TorBox's own private CDN links can use the Worker-only fallback.
// The browser never supplies a URL. Check each hop before making a request.
export function inspect(raw, env, base) {
  let url;
  try { url = new URL(raw, base); } catch { throw new LookupError('tb_bad_link'); }
  const trusted = cdn.test(url.hostname) && !url.port && url.hostname !== 'api.torbox.app';
  if (url.protocol === 'http:' && trusted) url.protocol = 'https:';
  if (url.protocol !== 'https:' || url.username || url.password || url.hostname === 'api.torbox.app')
    throw new LookupError('tb_bad_link');

  const key = env.TORBOX_API_KEY.trim();
  let decoded = url.href;
  let privateLink = false;
  for (let depth = 0; depth < 5; depth++) {
    if ([env.FILELIST_PASSKEY, env.ADDON_TOKEN].some(s => s?.trim() && decoded.includes(s.trim())))
      throw new LookupError('tb_private_link');
    if (decoded.includes(key)) privateLink = true;
    if (!/%[0-9a-f]{2}/i.test(decoded)) {
      if (privateLink && (!trusted || env.WORKER_MODE !== true)) throw new LookupError('tb_private_link');
      if (base && !trusted) throw new LookupError('tb_bad_link');
      return {url, privateLink};
    }
    decoded = decoded.replace(/%([0-9a-f]{2})/ig, (_,hex) => String.fromCharCode(parseInt(hex,16)));
  }
  throw new LookupError('tb_bad_link');
}

// Never copy upstream headers, error bodies or redirect locations wholesale.
async function openMedia(target, env, request, method, range, size) {
  if (method !== 'GET' && method !== 'HEAD') throw new LookupError('bad_request');
  const headers = { 'Accept-Encoding': 'identity' };
  if (range) {
    if (!/^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/i.test(range)) throw new LookupError('bad_request');
    headers.Range = range;
  }
  const seen = new Set();
  for (;;) {
    if (!target.privateLink) return target.url.href;
    const href = target.url.href;
    if (seen.has(href) || seen.size >= 4) throw new LookupError('tb_redirect_loop');
    seen.add(href);
    const controller = new AbortController();
    // Bound the handshake only. A timeout on the body would cut off long videos.
    const timer = setTimeout(() => controller.abort(), 15000);
    let response;
    try {
      response = await request(href, { method, headers, redirect: 'manual', cache: 'no-store', signal: controller.signal });
    } catch {
      throw new LookupError(controller.signal.aborted ? 'tb_timeout' : 'tb_cdn_network');
    } finally { clearTimeout(timer); }

    const {status, body} = response;
    const get = name => response.headers.get(name);
    if (redirects.has(status)) {
      await body?.cancel();
      const next = get('location');
      if (!next) throw new LookupError('tb_bad_link');
      target = inspect(next, env, href);
      continue;
    }
    if (status === 416) {
      await body?.cancel();
      return {status, headers: {'Content-Range': 'bytes */' + size}, body:null};
    }
    const fail = async code => {
      await body?.cancel();
      throw new LookupError(code);
    };
    if (status !== 200 && status !== 206) return fail('tb_cdn_' + status);
    const type = (get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    if (!/^(?:video\/[a-z0-9.+-]+|application\/(?:octet-stream|x-matroska|force-download|download)|binary\/octet-stream)$/.test(type)
        || get('content-encoding') && get('content-encoding') !== 'identity') return fail('tb_cdn_format');
    const output = {'Accept-Ranges':'bytes','Content-Type':type, 'Cache-Control':'private, no-store'};
    if (status === 206) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(get('content-range') || '');
      if (!match || +match[1] > +match[2] || +match[2] >= size || +match[3] !== size)
        return fail('tb_cdn_range');
      output['Content-Range'] = match[0];
    }
    if (/^\d+$/.test(get('content-length') || '')) output['Content-Length'] = get('content-length');
    if (method === 'HEAD') await body?.cancel();
    return { status, headers: output, body: method === 'HEAD' ? null : body };
  }
}

// A private target is held only inside this closure. It can never become
// the public Location header, even if a caller treats it as a plain object.
export function playbackTarget(raw, env, request, size) {
  const target = inspect(raw, env);
  if (!target.privateLink) return target.url.href;
  return { open: (method, range) => openMedia(target, env, request, method, range, size) };
}
