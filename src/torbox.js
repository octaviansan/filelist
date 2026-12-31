import { createSubtitleLookup, reportedTracks, subtitleLabel } from './subtitles.mjs';
import { inspect, playbackTarget } from './playback.js';
import { LookupError, readBytes } from './filelist.js';

const origin = 'https://api.torbox.app';
const root = '/v1/api/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const baseName = s => String(s).split('/').pop();

function matchingFile(files, file) {
  const candidates = files.filter(f => Number(f.size) === file.length);
  return candidates.find(f => baseName(f.name) === baseName(file.name))
    ?? (candidates.length === 1 ? candidates[0] : null);
}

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
  const subtitles = createSubtitleLookup(env.WORKER_MODE === true && key, request, link => inspect(link, env).url.href);
  const wait = Math.max(0, Math.min(25, Number(env.TORBOX_WAIT_SECONDS ?? 20))) * 1000;
  const onlyCached = /^(?:1|true|yes)$/i.test(env.TORBOX_ONLY_CACHED || '');
  const pending = new Map();
  const known = new Map(); // infoHash -> { id, until }

  async function call(path, { method = 'GET', query = {}, form, token = false } = {}) {
    const url = new URL(root + path, origin); // origin is pinned
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    if (token) url.searchParams.set('token', key); // requestdl only; the URL stays server-side
    let response;
    try {
      response = await request(url, {
        method, body: form, redirect: 'manual', signal: AbortSignal.timeout(10_000),
        headers: { ...(token ? {} : {Authorization: 'Bearer ' + key}), Accept: 'application/json', 'User-Agent': 'FileList-Stremio/1.4.0' }
      });
    } catch (e) {
      throw new LookupError(['TimeoutError', 'AbortError'].includes(e.name) ? 'tb_timeout' : 'tb_network');
    }
    if (token && [301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      return { data: response.headers.get('location') };
    }
    let body = null;
    try { body = JSON.parse((await readBytes(response, 2 * 1024 ** 2)).toString('utf8')); } catch (e) {
      if (e instanceof LookupError) throw e;
    }
    if (!response.ok || !body?.success) throw new LookupError(codeFrom(response.status, body));
    return body;
  }

  async function info(id, hash) {
    const { data } = await call('torrents/myitem', { query: { id, files: 'true', bypass_cache: 'true' } });
    if (data && (String(data.id) !== String(id) || (data.hash && data.hash.toLowerCase() !== hash)))
      throw new LookupError('tb_identity');
    return data;
  }

  async function existing(hash) {
    const {data} = await call('torrents/mylist', {query: {limit: 50, files: 'false', bypass_cache: 'true'}});
    return Array.isArray(data) ? data.find(t => t.hash?.toLowerCase() === hash)?.id : null;
  }

  async function add(torrent, hash) {
    const prior = await existing(hash).catch(() => null);
    if (prior != null) return prior;
    const form = new FormData();
    form.set('file', new Blob([torrent], { type: 'application/x-bittorrent' }), 'release.torrent');
    form.set('seed', '3');          // 3 = do not seed on TorBox
    form.set('allow_zip', 'false');
    let data;
    try {
      ({data} = await call('torrents/createtorrent', { method: 'POST', form }));
    } catch (e) {
      // A concurrent client may already have added this release.
      const found = await existing(hash).catch(() => null);
      if (found != null) return found;
      throw e;
    }
    if (data?.queued_id && !data.torrent_id) throw new LookupError('tb_queued');
    return data?.torrent_id ?? data?.id ?? await existing(hash);
  }

  // Stremio may probe with HEAD and open several byte ranges concurrently.
  async function transfer(torrent, hash) {
    const hit = known.get(hash);
    if (hit && hit.until > Date.now()) return hit.id;
    if (pending.has(hash)) return pending.get(hash);
    const promise = add(torrent, hash).then(id => {
      if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw new LookupError('tb_no_id');
      if (known.size >= 100) known.delete(known.keys().next().value);
      known.set(hash, { id, until: Date.now() + 30 * 60_000 });
      return id;
    }).finally(() => pending.delete(hash));
    pending.set(hash, promise);
    return promise;
  }

  async function ready(id, hash) {
    const until = Date.now() + wait;
    for (;;) {
      const t = await info(id, hash);
      // myitem only exposes files after completion. Some cached items lack the flags.
      if (t?.files?.length && (t.download_finished || t.download_present ||
          ['cached','completed','uploading'].includes(t.download_state) ||
          (t.download_finished == null && t.download_present == null && !t.download_state))) return t;
      if (Date.now() + 1000 > until) throw new LookupError('tb_pending');
      await sleep(1000);
    }
  }

  return {
    enabled: Boolean(key),
    onlyCached,
    async check() { await call('user/me'); },
    async annotate(items) {
      await subtitles.annotate(items.map(item => {
        item.hash = item.infoHash.toLowerCase();
        item.slot = item.file.index;
        item.pick = files => matchingFile(files, item.file);
        return item;
      }));
    },
    async cached(hashes, items = []) {
      const list = hashes.filter(h => /^[a-f0-9]{40}$/i.test(h)).map(h => h.toLowerCase());
      const out = new Set();
      if (!list.length) return out;
      const { data } = await call('torrents/checkcached', { query: { hash: list.join(','), format: 'list' } });
      const put = x => {
        const h = typeof x === 'string' ? x : x?.hash;
        if (!/^[a-f0-9]{40}$/i.test(h || '')) return;
        out.add(h.toLowerCase());
        if (Array.isArray(x.files)) {
          for (const item of items.filter(i => i.infoHash.toLowerCase() === h.toLowerCase())) {
            const match = matchingFile(x.files.filter(Boolean), item.file);
            item.label = subtitleLabel(reportedTracks(match)) || item.label;
          }
        }
      };
      if (Array.isArray(data)) data.forEach(put);
      else if (data && typeof data === 'object') Object.entries(data).forEach(([hash, value]) => put({hash, files: value?.files}));
      return out;
    },
    // Resolve only the requested file to a safe URL or a private media handle.
    async resolve({ torrent, infoHash, file }, ip) {
      const hash = infoHash.toLowerCase();
      let id, t;
      try {
        id = await transfer(torrent, hash);
        t = await ready(id, hash);
      } catch (e) {
        if (!(e instanceof LookupError) || e.message !== 'tb_pending') known.delete(hash);
        throw e;
      }
      subtitles.refresh();
      const match = matchingFile(t.files, file);
      if (match?.id == null) throw new LookupError('tb_file_unmatched');
      // Request only the chosen file. Resolve the CDN target without automatic redirects.
      const query = { torrent_id: id, file_id: match.id, redirect: 'true', append_name: 'true' };
      if (ip && /^[0-9a-f:.]{3,45}$/i.test(ip)) query.user_ip = ip;
      const { data } = await call('torrents/requestdl', { query, token: true });
      return playbackTarget(data, env, request, file.length);
    }
  };
}
