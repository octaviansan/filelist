import { LookupError, readBytes } from './filelist.js';

const origin = 'https://api.torbox.app';
const root = '/v1/api/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const baseName = s => String(s).split('/').pop();

// Map TorBox failures to short codes. Never forward a body, URL or key.
function codeFrom(status, body) {
  const err = typeof body?.error === 'string' ? body.error : '';
  if ([401, 403].includes(status) || /^(?:BAD_TOKEN|AUTH_ERROR|NO_AUTH|PLAN_RESTRICTED_FEATURE)$/.test(err))
    return err === 'PLAN_RESTRICTED_FEATURE' ? 'tb_plan' : 'tb_auth';
  if (status === 429) return 'tb_429';
  if (/^[A-Z][A-Z_]{2,40}$/.test(err)) return 'tb_' + err.toLowerCase();
  return 'tb_' + status;
}

export function createTorbox(env, request = fetch) {
  const key = env.TORBOX_API_KEY?.trim();
  const wait = Math.max(0, Math.min(25, Number(env.TORBOX_WAIT_SECONDS ?? 20))) * 1000;
  const onlyCached = /^(?:1|true|yes)$/i.test(env.TORBOX_ONLY_CACHED || '');
  const known = new Map(); // infoHash -> { id, until }

  async function call(path, { method = 'GET', query = {}, form, token = false } = {}) {
    const url = new URL(root + path, origin); // origin is pinned
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    if (token) url.searchParams.set('token', key); // requestdl only; the URL stays server-side
    let response;
    try {
      response = await request(url, {
        method, body: form, redirect: 'manual', signal: AbortSignal.timeout(10_000),
        headers: { Authorization: 'Bearer ' + key, Accept: 'application/json', 'User-Agent': 'FileList-Stremio/1.3.0' }
      });
    } catch (e) {
      throw new LookupError(['TimeoutError', 'AbortError'].includes(e.name) ? 'tb_timeout' : 'tb_network');
    }
    let body = null;
    try { body = JSON.parse((await readBytes(response, 2 * 1024 ** 2)).toString('utf8')); } catch (e) {
      if (e instanceof LookupError) throw e;
    }
    if (!response.ok || !body?.success) throw new LookupError(codeFrom(response.status, body));
    return body;
  }

  async function info(id) {
    const { data } = await call('torrents/mylist', { query: { id, bypass_cache: 'true' } });
    return Array.isArray(data) ? data[0] : data;
  }

  async function add(torrent, infoHash) {
    const hit = known.get(infoHash);
    if (hit && hit.until > Date.now()) return hit.id;
    const form = new FormData();
    form.set('file', new Blob([torrent], { type: 'application/x-bittorrent' }), 'release.torrent');
    form.set('seed', '3');          // 3 = do not seed on TorBox
    form.set('allow_zip', 'false');
    const { data } = await call('torrents/createtorrent', { method: 'POST', form });
    const id = data?.torrent_id;
    if (!Number.isInteger(id)) throw new LookupError(data?.queued_id ? 'tb_queued' : 'tb_no_id');
    known.set(infoHash, { id, until: Date.now() + 30 * 60_000 });
    return id;
  }

  async function ready(id) {
    const until = Date.now() + wait;
    for (;;) {
      const t = await info(id);
      if (t?.files?.length && (t.download_finished || t.download_present)) return t;
      if (Date.now() + 2000 > until) throw new LookupError('tb_pending');
      await sleep(2000);
    }
  }

  return {
    enabled: Boolean(key),
    onlyCached,
    async check() { await call('user/me'); },
    async cached(hashes) {
      const list = hashes.filter(h => /^[a-f0-9]{40}$/i.test(h)).map(h => h.toLowerCase());
      const out = new Set();
      if (!list.length) return out;
      const { data } = await call('torrents/checkcached', { query: { hash: list.join(','), format: 'list' } });
      const put = x => {
        const h = typeof x === 'string' ? x : x?.hash;
        if (/^[a-f0-9]{40}$/i.test(h || '')) out.add(h.toLowerCase());
      };
      if (Array.isArray(data)) data.forEach(put);
      else if (data && typeof data === 'object') Object.keys(data).forEach(put);
      return out;
    },
    // .torrent bytes in, short-lived CDN URL out.
    async resolve({ torrent, infoHash, file }, ip) {
      const hash = infoHash.toLowerCase();
      let id, t;
      try {
        id = await add(torrent, hash);
        t = await ready(id);
      } catch (e) {
        if (!(e instanceof LookupError) || e.message !== 'tb_pending') known.delete(hash);
        throw e;
      }
      const match = t.files.find(f => Number(f.size) === file.length && baseName(f.name) === baseName(file.name))
        ?? t.files.find(f => Number(f.size) === file.length);
      if (!match) throw new LookupError('tb_file_unmatched');
      const query = { torrent_id: id, file_id: match.id, zip_link: 'false' };
      if (ip && /^[0-9a-f:.]{3,45}$/i.test(ip)) query.user_ip = ip;
      const { data } = await call('torrents/requestdl', { query, token: true });
      let url;
      try { url = new URL(data); } catch { throw new LookupError('tb_bad_link'); }
      if (url.protocol !== 'https:') throw new LookupError('tb_bad_link');
      return url.href;
    }
  };
}
