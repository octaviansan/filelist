import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { toTorrentFile } from 'parse-torrent';
import { buildServer } from '../src/index.js';

const env = {
  FILELIST_USERNAME: 'example-user', FILELIST_PASSKEY: 'fake-passkey', TORBOX_API_KEY: 'fake-torbox-key',
  ADDON_TOKEN: randomBytes(32).toString('base64'), PUBLIC_URL: 'https://addon.example', TORBOX_WAIT_SECONDS: '0'
};
const film = { id: 10, name: 'Example.1080p', seeders: 12, size: 2 ** 30, category: 'Movies HD' };
const ok = data => Response.json({ success: true, data });

async function setup(t, torbox, config = env) {
  const calls = [];
  const server = buildServer(config, async (url, opts) => {
    if (url.hostname === 'api.torbox.app') {
      calls.push({ path: url.pathname.replace('/v1/api/', ''), url, opts });
      return torbox(url, opts);
    }
    if (url.searchParams.get('action') === 'latest-torrents') return Response.json([film]);
    if (url.pathname === '/api.php') return Response.json([film]);
    return new Response(toTorrentFile({
      info: { name: 'Fixture', private: 1, 'piece length': 16384, pieces: Buffer.alloc(20),
        files: [{ path: ['Example.mkv'], length: 100 }] },
      announce: ['https://reactor.filelist.io/x/announce']
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const get = (path, opts) => fetch('http://127.0.0.1:' + server.address().port + path, { redirect: 'manual', ...opts });
  const { path } = await (await get('/check', { method: 'POST', headers: { authorization: 'Bearer ' + config.ADDON_TOKEN } })).json();
  return { calls, get, root: path.replace('/manifest.json', '') };
}

const hashOf = async f => {
  const s = await (await f.get(f.root + '/stream/movie/tt1254207.json')).json();
  return s;
};

test('streams point at the addon, never expose keys, and mark cached releases', async t => {
  const f = await setup(t, url => url.pathname.endsWith('checkcached') ? ok([]) : ok({}));
  // First call: nothing cached
  let { streams } = await hashOf(f);
  assert.equal(streams.length, 1);
  assert.match(streams[0].url, /^https:\/\/addon\.example\/[\w-]{43}\/play\/10\/0\/Example\.mkv$/);
  assert.ok(streams[0].description.includes('download'));
  assert.ok(!JSON.stringify(streams).includes('passkey') && !JSON.stringify(streams).includes(env.TORBOX_API_KEY));
  assert.ok(!('infoHash' in streams[0]));
});

test('cached hash is flagged and sorted first', async t => {
  const f = await setup(t, (url) => {
    if (url.pathname.endsWith('checkcached')) return ok(Object.fromEntries(url.searchParams.get('hash').split(',').map(h => [h, {}])));
    return ok({});
  });
  const { streams } = await hashOf(f);
  assert.match(streams[0].name, /⚡/);
});

test('TORBOX_ONLY_CACHED hides uncached releases', async t => {
  const f = await setup(t, () => ok([]), { ...env, TORBOX_ONLY_CACHED: '1' });
  const { streams } = await hashOf(f);
  assert.ok(streams.every(s => !s.url)); // falls back to the "Open release" card
});

test('play uploads the .torrent, picks the right file and redirects to the CDN link', async t => {
  const f = await setup(t, (url, opts) => {
    if (url.pathname.endsWith('createtorrent')) {
      assert.equal(opts.method, 'POST');
      assert.ok(opts.body.get('file') instanceof Blob);
      assert.equal(opts.headers.Authorization, 'Bearer ' + env.TORBOX_API_KEY);
      return ok({ torrent_id: 77 });
    }
    if (url.pathname.endsWith('mylist')) return ok({ id: 77, download_finished: true, files: [{ id: 5, name: 'Fixture/Example.mkv', size: 100 }] });
    if (url.pathname.endsWith('requestdl')) {
      assert.equal(url.searchParams.get('file_id'), '5');
      assert.equal(url.searchParams.get('token'), env.TORBOX_API_KEY);
      return ok('https://cdn.torbox.example/file.mkv');
    }
    throw Error('unexpected ' + url.pathname);
  });
  await f.get(f.root + '/stream/movie/tt1254207.json'); // fills the release cache
  const res = await f.get(f.root + '/play/10/0/Example.mkv');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'https://cdn.torbox.example/file.mkv');
  assert.equal((await f.get('/wrongcode/play/10/0')).status, 404);
});

test('unfinished downloads answer 503 and never leak the key', async t => {
  const f = await setup(t, url => url.pathname.endsWith('createtorrent') ? ok({ torrent_id: 1 })
    : ok({ id: 1, download_finished: false, download_present: false, files: [] }));
  const res = await f.get(f.root + '/play/10/0/x.mkv');
  assert.equal(res.status, 503);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { error: 'tb_pending' });
});

test('bad TorBox key is reported as tb_auth on /check', async t => {
  const f = await setup(t, () => Response.json({ success: false, error: 'BAD_TOKEN' }, { status: 403 }));
  const rsp = await f.get('/check', { method: 'POST', headers: { authorization: 'Bearer ' + env.ADDON_TOKEN } });
  assert.equal((await rsp.json()).torbox, 'tb_auth');
});
