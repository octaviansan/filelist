import { reportedTracks } from './subtitles.mjs';
import parseTorrent from 'parse-torrent';

const base = 'https://filelist.io/';
const hour = 3600_000;

export class LookupError extends Error {}
export const codeOf = e => e instanceof LookupError ? e.message : 'internal';

// Share work across simultaneous catalog requests, stream requests and retries.
function memoize(ttl, limit, load) {
  const values = new Map();
  return (key, ...args) => {
    const old = values.get(key);
    if (old && old.until > Date.now()) return old.promise;
    if (values.size >= limit) values.delete(values.keys().next().value);
    const promise = load(key, ...args).catch(error => {
      if (values.get(key)?.promise === promise) values.delete(key);
      throw error;
    });
    values.set(key, { promise, until: Date.now() + ttl });
    return promise;
  };
}

export async function readBytes(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new LookupError('oversize');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > limit) throw new LookupError('oversize');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// FileList uses 403 for more than one condition. Return only known codes:
// never forward a response body or an error string to a log or to Stremio.
async function denialCode(response) {
  const fallback = 'api_' + response.status;
  try {
    const raw = (await readBytes(response, 8192)).toString('utf8').trim();
    const data = raw.startsWith('{') ? JSON.parse(raw) : raw;
    const message = typeof data === 'string' ? data : data.error?.message ?? data.error ?? data.message;
    if (typeof message !== 'string') return fallback;
    if (/too many (?:failed |invalid )?(?:authentications?|attempts?|logins?)|temporarily (?:banned|blocked|locked)/i.test(message))
      return 'api_login_limit';
    if (/(?:invalid|wrong|incorrect|missing|empty).{0,60}(?:user[ _-]?name|passkey|credentials)|(?:passkey|user[ _-]?name|credentials).{0,60}(?:invalid|wrong|incorrect|empty)/i.test(message))
      return 'api_credentials';
    if (/\bip(?: address)?\b.{0,50}(?:blocked|banned|not allowed|denied)|(?:blocked|banned|disallowed) ip\b/i.test(message))
      return 'api_host_denied';
  } catch { /* An unknown or oversized body is still an access denial. */ }
  return fallback;
}

function normalize(row) {
  const id = String(row?.id ?? '');
  if (!/^[1-9]\d{0,12}$/.test(id) || typeof row.name !== 'string' || !row.name.trim()) return null;
  const category = String(row.category?.name ?? row.category ?? row.category_id ?? '');
  if (/^(7|8|9|10|11|17|22|30|XXX|Games.*|Apps|Linux|Audio|FLAC)$/i.test(category)) return null;
  const series = /serial|tv[ .-]?series|k[ .-]?drama|anime|^(?:tv|14|21|23|24|27|31)$/i.test(category)
    || /(?:^|[^a-z0-9])(?:S\d{1,3}(?!\d)|\d{1,2}x\d{1,3}|Season[ ._-]*\d)/i.test(row.name);
  return {
    id, name: row.name.trim().slice(0, 400), type: series ? 'series' : 'movie',
    size: Number(row.size) || 0, seeders: Number(row.seeders) || 0,
    leechers: Number(row.leechers) || 0, free: Boolean(Number(row.freeleech)),
    tracks: reportedTracks(row), download: row.download_link
  };
}

export function createClient(env, request = fetch) {
  const user = env.FILELIST_USERNAME?.trim();
  const key = env.FILELIST_PASSKEY?.trim();
  const ttl = Math.max(30, Math.min(1800, Number(env.CACHE_TTL_SECONDS) || 300)) * 1000;
  let hold = 0, reason, active = 0;
  const calls = [];
  const recent = new Map();

  async function get(url, headers, stage, timeout) {
    if (!user || !key) throw new LookupError('credentials_missing');
    if (Date.now() < hold) throw new LookupError(reason);
    if (active >= 8) throw new LookupError('busy');
    if (stage === 'api') {
      while (calls.length && calls[0] <= Date.now() - hour) calls.shift();
      if (calls.length >= 140) throw new LookupError('hourly_limit');
      calls.push(Date.now());
    }
    active++;
    try {
      const response = await request(url, {
        headers: { 'User-Agent': 'FileList-Stremio/1.4.0', ...headers },
        redirect: 'manual', signal: AbortSignal.timeout(timeout)
      });
      const { status } = response;
      const html = /text\/html/i.test(response.headers.get('content-type') || '');
      if (!response.ok || html) {
        const denied = stage === 'api' && [401, 403].includes(status);
        const inspect = denied && !html;
        const code = inspect ? await denialCode(response) : stage + '_' + status + (html ? '_html' : '');
        if (!inspect) await response.body?.cancel();
        if (stage === 'api' && status === 404 && !html &&
            url.searchParams.get('action') === 'search-torrents') return null;
        if (status === 429 || denied) {
          reason = code;
          hold = Date.now() + (code === 'api_login_limit' ? hour : 300_000);
        }
        throw new LookupError(code);
      }
      return await readBytes(response, stage === 'api' ? 4 * 1024 ** 2 : 8 * 1024 ** 2);
    } catch (e) {
      if (e instanceof LookupError) throw e;
      throw new LookupError(stage + (['TimeoutError', 'AbortError'].includes(e.name) ? '_timeout' : '_network'));
    } finally { active--; }
  }

  const search = memoize(ttl, env.WORKER_MODE === true ? 12 : 100, async params => {
    // Pin the origin even if an old Render Blueprint still sets FILELIST_API_URL.
    const url = new URL('api.php?' + params, base);
    const bytes = await get(url, {
      Accept: 'application/json',
      Authorization: 'Basic ' + Buffer.from(user + ':' + key).toString('base64')
    }, 'api', 4800);
    if (!bytes) return [];
    let data;
    try { data = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
    catch { throw new LookupError('api_non_json'); }
    const rows = Array.isArray(data) ? data : data?.torrents ?? data?.results ?? data?.data;
    if (!Array.isArray(rows)) throw new LookupError(data?.error ? 'api_rejected' : 'api_format');
    if (!rows.length && url.searchParams.get('action') === 'latest-torrents') throw new LookupError('api_empty');
    if (rows.length && !rows.some(r => r?.id && r?.name)) throw new LookupError('api_format');
    if (url.searchParams.get('action') === 'latest-torrents') return [];
    const list = rows.slice(0, 300).map(normalize).filter(Boolean).sort((a,b) => b.seeders - a.seeders);
    for (const row of list) {
      if (recent.size >= 1200) recent.delete(recent.keys().next().value);
      recent.set(row.id, { row, until: Date.now() + hour });
    }
    return list;
  });

  const metadata = memoize(hour, env.WORKER_MODE === true ? 6 : 120, async (id, link) => {
    // Keep FileList's signed query only on the exact HTTPS download endpoint.
    const url = new URL('download.php', base);
    url.searchParams.set('id', id);
    url.searchParams.set('passkey', key);
    if (link) {
      try {
        const supplied = new URL(link, base);
        if (supplied.origin === url.origin && supplied.pathname === url.pathname &&
            supplied.searchParams.get('id') === id && supplied.searchParams.get('passkey')) {
          url.search = supplied.search;
        }
      } catch { /* Use the canonical download endpoint. */ }
    }
    const bytes = await get(url, {}, 'torrent', 3200);
    if (bytes.length <= 20 || bytes[0] !== 100) throw new LookupError('torrent_format');
    try {
      const { infoHash, files, announce } = await parseTorrent(bytes);
      if (!/^[a-f0-9]{40}$/i.test(infoHash) || !files.length) throw new Error();
      return { infoHash, files, announce, torrent: bytes };
    } catch { throw new LookupError('torrent_format'); }
  });

  return {
    search: params => search(new URLSearchParams({ output: 'json', ...params }).toString()),
    metadata: row => metadata(row.id, row.download),
    lookup(id) {
      const item = recent.get(id);
      if (item?.until > Date.now()) return item.row;
      recent.delete(id);
    }
  };
}
