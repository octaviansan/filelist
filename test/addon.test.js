import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { toTorrentFile } from 'parse-torrent';
import { buildServer } from '../src/index.js';

const env = {
  FILELIST_USERNAME: 'example-user', FILELIST_PASSKEY: 'fake-passkey',
  ADDON_TOKEN: randomBytes(32).toString('base64'), FILELIST_API_URL: 'https://legacy.invalid/api.php'
};
const tracker = 'https://reactor.filelist.io/example/announce';
const film = { id: 10, name: 'Example.1080p', seeders: 12, size: 2 ** 30, category: 'Movies HD' };
const pack = { id: 11, name: 'Example.S02.720p', category: 'TV-Series HD' };
function torrent(names = ['Example.mkv'], announce = [tracker]) {
  const info = {
    name: 'Fixture', private: 1, 'piece length': 16384, pieces: Buffer.alloc(20),
    files: names.map((name, i) => ({ path: [name], length: 100 - i }))
  };
  return new Response(toTorrentFile({ info, announce }));
}
async function fixture(t, responder, config = env) {
  const requests = [];
  const server = buildServer(config, async (url, opts) => {
    requests.push({url, opts});
    if (url.searchParams.get('action') === 'latest-torrents') return Response.json([film]);
    return responder(url, opts);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const get = (path, opts) => fetch('http://127.0.0.1:' + server.address().port + path, opts);
  const check = (query = '', token = env.ADDON_TOKEN) => get('/check' + query, {
    method: 'POST', headers: { authorization: 'Bearer ' + token }
  });
  async function prefix(query) {
    const rsp = await check(query);
    assert.equal(rsp.status, 200);
    const { path } = await rsp.json();
    assert.match(path, /^\/[a-zA-Z0-9_-]{43}\/manifest.json$/);
    return path.replace('/manifest.json', '');
  }
  return { requests, get, check, prefix };
}

test('public endpoints never reach FileList or contain secrets, with or without a token', async t => {
  for (const token of ['', 'short', env.FILELIST_PASSKEY, env.ADDON_TOKEN]) {
    const f = await fixture(t, () => { throw Error(); }, { ...env, ADDON_TOKEN: token });
    for (const page of ['/', '/configure', '/healthz', '/manifest.json', '/setup.js']) {
      const res = await f.get(page);
      assert.equal(res.status, 200);
      const data = await res.text();
      for (const secret of [env.ADDON_TOKEN, env.FILELIST_PASSKEY, env.FILELIST_USERNAME]) assert.ok(!data.includes(secret));
    }
    for (const suffix of ['/catalog/movie/filelist-movies/search=abc.json','/stream/movie/tt1254207.json','/meta/movie/fl:1.json']) {
      for (const path of [suffix, '/invalid' + suffix]) assert.equal((await f.get(path)).status, 404);
    }
    assert.ok(!(await f.check('', 'wrong')).ok);
    if (token !== env.ADDON_TOKEN) assert.equal((await f.check()).status, 503);
    assert.equal(f.requests.length, 0);
  }
});

test('movie request uses FileList.io Basic auth, selects video, restricts trackers and caches metadata', async t => {
  const f = await fixture(t, u => u.pathname === '/api.php'
    ? Response.json([{ ...film, download_link: 'https://elsewhere.invalid/download.php?id=10' }])
    : torrent(['Sample.mkv', 'Film.mkv'], ['http://public.invalid/announce', tracker]));
  const root = await f.prefix();
  const manifest = await (await f.get(root + '/manifest.json')).json();
  assert.ok(manifest.resources.find(r => r.name === 'stream').types.includes('series'));
  const suffix = '/stream/movie/tt1254207.json';
  const responses = await Promise.all([f.get(root + suffix), f.get(root + suffix)]);
  assert.equal(responses[0].headers.get('access-control-allow-origin'), '*');
  assert.match(responses[0].headers.get('cache-control'), /no-store/);
  const { streams } = await responses[0].json();
  assert.equal(streams.length, 1);
  assert.deepEqual(streams[0].sources, ['tracker:' + tracker]);
  assert.match(streams[0].infoHash, /^[a-f0-9]{40}$/);
  assert.equal(streams[0].fileIdx, 1);
  assert.match(streams[0].name, /FileList/);
  assert.equal(f.requests.length, 3);
  assert.ok(f.requests.every(r => r.url.origin === 'https://filelist.io' && r.opts.redirect === 'manual'));
  const search = f.requests[1];
  assert.equal(search.url.searchParams.get('query'), 'tt1254207');
  assert.ok(!search.url.href.includes(env.FILELIST_PASSKEY));
  assert.equal(search.opts.headers.Authorization, 'Basic ' + Buffer.from('example-user:fake-passkey').toString('base64'));
  assert.equal(f.requests[2].url.pathname, '/download.php');
  assert.equal(f.requests[2].opts.headers.Authorization, undefined);
});

test('encoded episode ID falls back to pack after 404 and picks the right index', async t => {
  const f = await fixture(t, u => {
    if (u.pathname === '/download.php') return torrent(['Show.S02E01.mkv','Show.S02E02.mkv','Show.S02E03.mkv']);
    if (u.searchParams.has('episode')) return Response.json({ error: 'none' }, {status:404});
    return Response.json([pack, { ...pack, id: 12, name: 'Show.S03E03' }]);
  });
  const root = await f.prefix();
  const {streams} = await (await f.get(root + '/stream/series/tt1234567%3A2%3A3.json')).json();
  assert.equal(streams.length, 1);
  assert.equal(streams[0].fileIdx, 2);
  assert.equal(f.requests[1].url.searchParams.get('season'), '2');
  assert.equal(f.requests[1].url.searchParams.get('episode'), '3');
  assert.ok(!f.requests[2].url.searchParams.has('episode'));
  const wrong = await (await f.get(root + '/stream/series/tt1234567:2:5.json')).json();
  assert.equal(wrong.streams[0].infoHash, undefined);
  assert.match(wrong.streams[0].externalUrl, /details.php\?id=11$/);
});

test('concurrent catalog requests share a search and preserve FileList ids', async t => {
  const f = await fixture(t, u => u.pathname === '/api.php' ? Response.json([film, pack]) : torrent());
  const root = await f.prefix();
  const [movies, series] = await Promise.all(['movie/filelist-movies','series/filelist-series'].map(async path =>
    (await f.get(root + '/catalog/' + path + '/search=Hello%20%26%20World.json')).json()));
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].url.searchParams.get('query'), 'Hello & World');
  assert.deepEqual(movies.metas.map(r => r.id), ['fl:10']);
  assert.deepEqual(series.metas.map(r => r.id), ['fl:11']);
  const meta = await (await f.get(root + '/meta/series/fl%3A11.json')).json();
  assert.equal(meta.meta.name, pack.name);
  const response = await (await f.get(root + '/stream/movie/fl:10.json')).json();
  assert.equal(response.streams[0].fileIdx, 0);
});

test('private tracker HTTP requires explicit opt-in and separate install link', async t => {
  const plain = tracker.replace('https:', 'http:');
  const f = await fixture(t, u => u.pathname === '/api.php' ? Response.json([film]) : torrent(undefined,[plain]));
  const root = await f.prefix();
  const suffix = '/stream/movie/tt1254207.json';
  const normal = await (await f.get(root + suffix)).json();
  assert.ok(normal.streams[0].externalUrl);
  const allowed = await f.prefix('?http=1');
  assert.notEqual(root, allowed);
  const mixed = await (await f.get(allowed + suffix)).json();
  assert.deepEqual(mixed.streams[0].sources,['tracker:' + plain]);
  assert.ok(!(await (await f.check()).text()).includes(plain));
});

test('API failures stay distinguishable from no results and never echo secrets', async t => {
  for (const [status, code] of [[401,'api_401'],[403,'api_403'],[429,'api_429'],[302,'api_302'],[200,'api_non_json']]) {
    const f = await fixture(t, () => new Response(env.FILELIST_PASSKEY, {status}));
    const root = await f.prefix();
    const res = await f.get(root + '/stream/movie/tt1254207.json');
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), {error:code});
  }
});

test('a bad download does not hide another valid stream or leak the link', async t => {
  const f = await fixture(t, u => {
    if (u.pathname === '/api.php') return Response.json([film, { ...film, id: 13 }]);
    if (u.searchParams.get('id') === '10') return new Response('login', {headers:{'content-type':'text/html'}});
    return torrent();
  });
  const root = await f.prefix();
  const res = await (await f.get(root + '/stream/movie/tt1254207.json')).json();
  assert.equal(res.streams.length, 1);
  assert.ok(res.streams[0].infoHash);
  assert.deepEqual((await (await f.check()).json()).last.errors, ['torrent_200_html']);
});

test('empty FileList search yields no fabricated streams', async t => {
  const f = await fixture(t, () => Response.json([]));
  const root = await f.prefix();
  assert.deepEqual(await (await f.get(root + '/stream/movie/tt1254207.json')).json(), { streams: [] });
});

test('diagnostics distinguish 403 responses without exposing rejected values or immediately retrying', async t => {
  for (const [reason, code] of [
    ['Invalid passkey/username', 'api_credentials'],
    ['Too many failed authentications', 'api_login_limit'],
    ['IP address is not allowed', 'api_host_denied'],
    ['Unknown denial', 'api_403']
  ]) {
    const f = await fixture(t, () => Response.json({ error: reason + ' ' + env.FILELIST_PASSKEY }, { status: 403 }));
    const prefix = await f.prefix();
    for (const id of ['tt1254207', 'tt1234567']) {
      const result = await f.get(prefix + '/stream/movie/' + id + '.json');
      assert.deepEqual(await result.json(), { error: code });
    }
    assert.equal(f.requests.length, 2);
  }
});
