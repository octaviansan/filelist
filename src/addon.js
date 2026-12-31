import { subtitleLabel } from './subtitles.mjs';
import { codeOf, LookupError } from './filelist.js';

const types = ['movie', 'series'];
const prefixes = ['tt', 'fl:'];
export const manifest = {
  id: 'ro.filelist.personal', name: 'FileList', version: '1.4.0',
  description: 'Personal FileList.io search and torrent streams for movies and TV episodes.',
  types, idPrefixes: prefixes,
  resources: [
    'catalog',
    { name: 'meta', types, idPrefixes: ['fl:'] },
    { name: 'stream', types, idPrefixes: prefixes }
  ],
  catalogs: types.map(type => ({
    type, id: 'filelist-' + (type === 'movie' ? 'movies' : 'series'),
    name: 'FileList search', extra: [{ name: 'search', isRequired: true }]
  }))
};

function label(row) {
  const size = row.size ? (row.size / 1024 ** 3).toFixed(2) + ' GiB · ' : '';
  return size + row.seeders + ' seeders · ' + row.leechers + ' leechers' + (row.free ? ' · Freeleech' : '');
}

function preview(row) {
  return { id: 'fl:' + row.id, type: row.type, name: row.name, description: label(row) };
}

function details(row) {
  return {
    name: 'FileList • Open release', description: row.name + '\n' + label(row) + '\nView on FileList.io',
    externalUrl: 'https://filelist.io/details.php?id=' + row.id
  };
}

function tags(name) {
  const matches = name.matchAll(/(?:^|[^a-z0-9])(?:s(?:eason)?[ ._-]*(\d{1,3})(?:[ ._-]*e(?:pisode)?[ ._-]*(\d{1,4}))?|(\d{1,2})x(\d{1,3}))(?!\d)/gi);
  return [...matches].map(m => ({ season: Number(m[1] ?? m[3]), episode: Number(m[2] ?? m[4]) }));
}

function rank(name, target) {
  if (!target) return 1;
  const tokens = tags(name);
  if (!tokens.length) return 1;
  if (tokens.some(t => t.season === target.season && t.episode === target.episode)) return 3;
  if (tokens.some(t => t.season === target.season && Number.isNaN(t.episode))) return 2;
  return 0;
}

function videosOf(files) {
  return files.map((f, index) => ({...f, index}))
    .filter(f => /\.(mkv|mp4|avi|m4v|webm|mov|ts|m2ts|mpg|mpeg|wmv)$/i.test(f.name) &&
      !/(?:^|[ ._-])(?:sample|trailer)(?:[ ._-]|$)/i.test(f.name))
    .sort((a,b) => b.length - a.length);
}

function pickFile(videos, target, row) {
  if (!target) {
    // A FileList catalog card for a pack does not identify a specific episode.
    if (row.type === 'series' && videos.length > 1) return null;
    return videos[0];
  }
  const exact = videos.find(f => rank(f.name, target) === 3);
  if (exact) return exact;
  if (rank(row.name, target) === 2) {
    const byNumber = videos.find(f => {
      const match = /(?:^|[ ._-])E(?:pisode)?[ ._-]*(\d{1,4})(?!\d)/i.exec(f.name);
      return !tags(f.name).length && match && Number(match[1]) === target.episode;
    });
    if (byNumber) return byNumber;
  }
  if (videos.length === 1 && !tags(videos[0].name).length && rank(row.name, target) === 3) return videos[0];
  return null; // Never guess from file order or size for an episode.
}

function trackerFor(announce, allowHttp) {
  const urls = announce.flatMap(value => {
    try {
      const url = new URL(value);
      if (url.username || url.password || url.hash ||
          !/^(?:[a-z0-9-]+\.)*filelist\.io$/i.test(url.hostname) ||
          !/\/announce(?:\.php)?\/?$/i.test(url.pathname)) return [];
      return [url];
    } catch { return []; }
  });
  return urls.find(u => u.protocol === 'https:') ||
    (allowHttp && urls.find(u => u.protocol === 'http:'));
}

async function makeStream(client, row, target, allowHttp, viaTorbox) {
  try {
    const { infoHash, files, announce } = await client.metadata(row);
    const videos = videosOf(files);
    const file = pickFile(videos, target, row);
    if (!file) return { error: target ? 'episode_unmatched' : 'no_video' };
    const subs = videos.length === 1 ? subtitleLabel(row.tracks) : '';
    if (viaTorbox) return { tb: { row, infoHash, file, label: subs } };
    const tracker = trackerFor(announce, allowHttp);
    if (!tracker) return { error: !allowHttp && trackerFor(announce, true) ? 'http_only' : 'no_tracker' };
    const quality = row.name.match(/(?:2160|1080|720|480)p|4K/i)?.[0];
    const description = (subs ? subs + '\n' : '') + row.name + '\n' + label(row);
    return { stream: {
      name: quality ? 'FileList\n' + quality : 'FileList',
      description, infoHash, fileIdx: file.index,
      sources: ['tracker:' + tracker.href],
      behaviorHints: { filename: file.name, videoSize: file.length }
    } };
  } catch (e) { return { error: codeOf(e) }; }
}

function matching(list, target) {
  return list.map(row => ({ row, score: rank(row.name, target) }))
    .filter(({score}) => score > 0)
    .sort((a,b) => b.score - a.score || b.row.seeders - a.row.seeders)
    .map(x => x.row);
}

function torboxStream({ row, file, label: subs }, cached, base) {
  const quality = row.name.match(/(?:2160|1080|720|480)p|4K/i)?.[0];
  const description = (cached ? '⚡ Cached on TorBox\n' : '☁ Will download on TorBox\n') + (subs ? subs + '\n' : '') + row.name + '\n' + label(row);
  return {
    name: 'TorBox' + (cached ? ' ⚡' : '') + (quality ? '\n' + quality : ''),
    description,
    url: base + '/play/' + row.id + '/' + file.index + '/' + encodeURIComponent(file.name),
    behaviorHints: { filename: file.name, videoSize: file.length, notWebReady: !/\.mp4$/i.test(file.name) }
  };
}

export function createAddon(client, env, torbox) {
  const max = Math.min(100, Math.max(1, Number(env.MAX_RESULTS) || 30));
  let last = null;
  const record = (summary) => {
    last = { ...summary, time: new Date().toISOString() };
    console.log('FileList', JSON.stringify(last));
  };

  async function resolve(type, id) {
    const own = /^fl:(\d+)$/.exec(id);
    if (own) {
      const row = client.lookup(own[1]);
      return { rows: row?.type === type ? [row] : [] };
    }
    const match = /^(tt\d{5,12})(?::(\d{1,3}):(\d{1,4}))?$/.exec(id);
    if (!match || (type === 'movie' && match[2])) return { rows: [] };
    const params = { action: 'search-torrents', type: 'imdb', query: match[1] };
    if (!match[2]) {
      if (type === 'series') return { rows: [] };
      return { rows: await client.search(params) };
    }
    const target = { season: Number(match[2]), episode: Number(match[3]) };
    let rows;
    try {
      rows = matching(await client.search({ ...params, ...target }), target);
    } catch (e) {
      if (codeOf(e) !== 'api_400') throw e;
      rows = [];
    }
    // A season pack often has no episode number in its release title.
    if (!rows.length) rows = matching(await client.search(params), target);
    return { rows, target };
  }

  return {
    get last() { return last; },
    async check() {
      await client.search({ action: 'latest-torrents', limit: '1' });
      if (!torbox?.enabled) return 'off';
      try { await torbox.check(); return 'ok'; } catch (e) { return codeOf(e); }
    },
    // Resolve one file of one FileList release to a TorBox CDN URL.
    async play(id, index, ip) {
      if (!torbox?.enabled) throw new LookupError('torbox_off');
      if (!/^[1-9]\d{0,12}$/.test(id) || !/^\d{1,5}$/.test(index)) throw new LookupError('bad_request');
      try {
        const meta = await client.metadata({ id });
        const file = meta.files[Number(index)];
        if (!file || !/\.(mkv|mp4|avi|m4v|webm|mov|ts|m2ts|mpg|mpeg|wmv)$/i.test(file.name)) throw new LookupError('no_video');
        const url = await torbox.resolve({ torrent: meta.torrent, infoHash: meta.infoHash, file: { name: file.name, length: file.length } }, ip);
        record({ type: 'play', resource: 'torbox', errors: [] });
        return url;
      } catch (e) {
        record({ type: 'play', resource: 'torbox', errors: [codeOf(e)] });
        throw e;
      }
    },
    async resource(kind, type, id, extra, allowHttp, base) {
      if (!types.includes(type)) throw new LookupError('bad_request');
      try {
        if (kind === 'catalog') {
          const query = (extra.get('search') || '').trim();
          if (!manifest.catalogs.some(c => c.type === type && c.id === id) || !query || query.length > 180) return { metas: [] };
          const rows = await client.search({ action: 'search-torrents', type: 'name', query });
          return { metas: rows.filter(t => t.type === type).slice(0, max).map(preview) };
        }
        if (kind === 'meta') {
          const row = /^fl:\d+$/.test(id) && client.lookup(id.slice(3));
          if (!row || row.type !== type) return { meta: null };
          const meta = preview(row);
          if (type === 'series') meta.videos = [{ id, title: row.name }];
          return { meta };
        }
        const { rows, target } = await resolve(type, id);
        // Bounded parallel fetches prevent one slow release from blocking all later ones.
        const chosen = rows.slice(0, Math.min(4, max));
        const viaTorbox = Boolean(torbox?.enabled && base);
        const results = await Promise.all(chosen.map(t => makeStream(client, t, target, allowHttp, viaTorbox)));
        let native = results.flatMap(r => r.stream ? [r.stream] : []);
        const errors = [...new Set(results.flatMap(r => r.error ? [r.error] : []))];
        if (viaTorbox) {
          const items = results.flatMap(r => r.tb ? [r.tb] : []);
          let cached = new Set();
          try { cached = await torbox.cached(items.map(i => i.infoHash), items); } catch (e) { errors.push(codeOf(e)); }
          await torbox.annotate?.(items.filter(i => cached.has(i.infoHash.toLowerCase())));
          native = items.map(i => ({ cached: cached.has(i.infoHash.toLowerCase()), item: i }))
            .filter(x => x.cached || !torbox.onlyCached)
            .sort((a, b) => b.cached - a.cached)
            .map(x => torboxStream(x.item, x.cached, base));
        }
        record({ type, matches: rows.length, playable: native.length, errors });
        return { streams: native.length ? native : chosen.map(details) };
      } catch (e) {
        record({ type, resource: kind, errors: [codeOf(e)] });
        throw e;
      }
    }
  };
}
