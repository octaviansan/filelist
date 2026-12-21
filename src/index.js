import 'dotenv/config';
import stremioAddonSdk from 'stremio-addon-sdk';
const { addonBuilder, serveHTTP } = stremioAddonSdk;
import parseTorrent from 'parse-torrent';

const PORT = Number(process.env.PORT || 7000);
const HOST = process.env.HOST || '0.0.0.0';
const FL_USERNAME = process.env.FILELIST_USERNAME;
const FL_PASSKEY = process.env.FILELIST_PASSKEY;
const API_URL = process.env.FILELIST_API_URL || 'https://filelist.ro/api.php';
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_SECONDS || 300) * 1000;
const MAX_RESULTS = Math.min(100, Math.max(1, Number(process.env.MAX_RESULTS || 30)));
const cache = new Map();
const torrentCache = new Map();

if (!FL_USERNAME || !FL_PASSKEY) {
  console.error('Missing FILELIST_USERNAME or FILELIST_PASSKEY. Copy .env.example to .env and configure them.');
  process.exit(1);
}

const manifest = {
  id: 'ro.filelist.personal',
  version: '1.0.0',
  name: 'FileList.ro',
  description: 'Search your FileList account and find matching private-tracker torrents.',
  logo: 'https://filelist.ro/favicon.ico',
  resources: [
    'catalog',
    { name: 'meta', types: ['movie', 'series'], idPrefixes: ['fl:'] },
    { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt', 'fl:'] }
  ],
  types: ['movie', 'series'],
  catalogs: [
    { type: 'movie', id: 'filelist-movies', name: 'FileList search', extra: [{ name: 'search', isRequired: false }] },
    { type: 'series', id: 'filelist-series', name: 'FileList search', extra: [{ name: 'search', isRequired: false }] }
  ],
  behaviorHints: { configurable: false, configurationRequired: false }
};

const builder = new addonBuilder(manifest);

function cacheGet(key) {
  const item = cache.get(key);
  if (!item || item.expires < Date.now()) { cache.delete(key); return undefined; }
  return item.value;
}
function cacheSet(key, value) { cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS }); }

async function filelistRequest(params) {
  const url = new URL(API_URL);
  url.searchParams.set('username', FL_USERNAME);
  url.searchParams.set('passkey', FL_PASSKEY);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (response.status === 404) return [];
  if (response.status === 429) throw new Error('FileList API rate limit reached (150 requests/hour). Wait before searching again.');
  if (!response.ok) throw new Error(`FileList API returned HTTP ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data)) {
    const message = data?.error || data?.message || 'Unexpected FileList API response';
    throw new Error(message);
  }
  return data;
}

async function searchByName(query) {
  const key = `name:${query.toLowerCase()}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  const results = await filelistRequest({ action: 'search-torrents', type: 'name', query, output: 'json' });
  const limited = results.slice(0, MAX_RESULTS);
  cacheSet(key, limited);
  return limited;
}

async function searchByImdb(imdb, episodeName = '') {
  const key = `imdb:${imdb}:${episodeName}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  const results = await filelistRequest({ action: 'search-torrents', type: 'imdb', query: imdb, name: episodeName, output: 'json' });
  const limited = results.slice(0, MAX_RESULTS);
  cacheSet(key, limited);
  return limited;
}

function bytes(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return 'Size unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  return `${(n / (1024 ** i)).toFixed(i > 1 ? 2 : 0)} ${units[i]}`;
}
function normalizeTorrent(t) {
  return {
    id: String(t.id), name: String(t.name || `FileList torrent ${t.id}`),
    size: Number(t.size || 0), seeders: Number(t.seeders || 0), leechers: Number(t.leechers || 0),
    imdb: t.imdb || '', download_link: t.download_link || '', category: t.category || '',
    freeleech: Boolean(Number(t.freeleech || 0)), upload_date: t.upload_date || ''
  };
}

async function getTorrentFile(torrent) {
  if (!torrent.download_link) throw new Error('FileList did not return a torrent download URL.');
  const cached = torrentCache.get(torrent.id);
  if (cached && cached.expires > Date.now()) return cached;
  const response = await fetch(torrent.download_link, { redirect: 'follow', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Could not download torrent metadata (HTTP ${response.status}).`);
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('text/html')) throw new Error('FileList returned a web page instead of a .torrent file. Check API access and passkey.');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > 10 * 1024 * 1024) throw new Error('Torrent metadata file is unexpectedly large.');
  const parsed = await parseTorrent(buffer);
  if (!parsed.infoHash) throw new Error('Could not extract torrent info hash.');
  const result = { infoHash: parsed.infoHash, files: parsed.files || [] };
  torrentCache.set(torrent.id, { ...result, expires: Date.now() + 60 * 60 * 1000 });
  return result;
}

function catalogItem(t) {
  const type = (String(t.category || '').toLowerCase().includes('serial') || String(t.category || '').toLowerCase().includes('anime')) ? 'series' : 'movie';
  return {
    id: `fl:${t.id}`, type, name: t.name,
    poster: undefined,
    description: `${bytes(t.size)} · ${t.seeders} seeders · ${t.leechers} leechers${t.freeleech ? ' · Freeleech' : ''}`,
    releaseInfo: t.upload_date ? t.upload_date.slice(0, 10) : undefined
  };
}

builder.defineCatalogHandler(async ({ type, extra = {} }) => {
  const query = String(extra.search || '').trim();
  if (!query) return { metas: [] };
  try {
    const results = (await searchByName(query)).map(normalizeTorrent);
    const filtered = results.filter(t => {
      const isSeries = /serial|anime/i.test(t.category);
      return type === 'series' ? isSeries : !isSeries;
    });
    return { metas: filtered.map(catalogItem) };
  } catch (error) {
    console.error('Catalog search failed:', error.message);
    return { metas: [] };
  }
});

builder.defineMetaHandler(async ({ type, id }) => {
  if (!id.startsWith('fl:')) return { meta: null };
  const torrentId = id.slice(3);
  const known = [...cache.values()].flatMap(x => Array.isArray(x.value) ? x.value : []).map(normalizeTorrent);
  const torrent = known.find(t => t.id === torrentId);
  return { meta: {
    id, type, name: torrent?.name || `FileList torrent ${torrentId}`,
    description: torrent ? `${bytes(torrent.size)} · ${torrent.seeders} seeders · ${torrent.leechers} leechers${torrent.freeleech ? ' · Freeleech' : ''}` : 'Open the stream list to load this FileList torrent.'
  } };
});

builder.defineStreamHandler(async ({ type, id }) => {
  try {
    if (id.startsWith('fl:')) {
      const torrentId = id.slice(3);
      // Resolve the torrent through a narrow name query only if an API search produced it;
      // direct id lookups are not part of FileList's documented API.
      const known = [...cache.values()].flatMap(x => Array.isArray(x.value) ? x.value : []).map(normalizeTorrent);
      const torrent = known.find(t => t.id === torrentId);
      if (!torrent) return { streams: [] };
      const parsed = await getTorrentFile(torrent);
      return { streams: [{ name: 'FileList', title: `${torrent.name}\n${bytes(torrent.size)} · ${torrent.seeders} seeders`, infoHash: parsed.infoHash }] };
    }

    const parts = id.split(':');
    const imdb = parts[0];
    const episodeName = type === 'series' && parts.length >= 3
      ? `S${String(parts[1]).padStart(2, '0')}E${String(parts[2]).padStart(2, '0')}`
      : '';
    const results = (await searchByImdb(imdb, episodeName)).map(normalizeTorrent);
    const streams = [];
    for (const torrent of results.slice(0, 10)) {
      try {
        const parsed = await getTorrentFile(torrent);
        streams.push({
          name: 'FileList',
          title: `${torrent.name}\n${bytes(torrent.size)} · ${torrent.seeders} seeders / ${torrent.leechers} leechers${torrent.freeleech ? ' · Freeleech' : ''}`,
          infoHash: parsed.infoHash
        });
      } catch (error) {
        console.warn(`Skipping torrent ${torrent.id}:`, error.message);
      }
    }
    return { streams };
  } catch (error) {
    console.error('Stream lookup failed:', error.message);
    return { streams: [] };
  }
});

serveHTTP(builder.getInterface(), { port: PORT, hostname: HOST });
console.log(`FileList Stremio addon listening on http://${HOST}:${PORT}/manifest.json`);
