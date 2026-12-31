import test from 'node:test';
import assert from 'node:assert/strict';
import { createTorbox } from '../src/torbox.js';

const hash = 'a'.repeat(40);
const file = { name: 'Pack/Example.S04E02.mkv', length: 5_123_456_789 };
const input = { torrent: Buffer.from('fixture'), infoHash: hash, file };
const env = { TORBOX_API_KEY: 'example-secret', TORBOX_WAIT_SECONDS: 0 };
const files = [
  { id: 2, name: 'Example.S04E01.mkv', size: file.length },
  { id: 7, name: 'Example.S04E02.mkv', size: file.length }
];
const cdn = 'https://cdn.example/video.mkv';

function fixture({ prior = true, item = {}, link = cdn, redirect = true } = {}) {
  const calls = [];
  const client = createTorbox(env, async (url, opts) => {
    const path = url.pathname.split('/').pop();
    calls.push({path, url, opts});
    if (path === 'requestdl' && redirect) return Response.redirect(link, 307);
    const data = {
      mylist: prior ? [{ id: 20, hash }, { id: 21, hash: 'b'.repeat(40) }] : [],
      createtorrent: { torrent_id: 20 },
      myitem: { id: 20, hash, files, download_state: 'cached', ...item },
      requestdl: link
    }[path];
    return Response.json({ success: true, data });
  });
  return { calls, play: () => client.resolve(input, '192.0.2.1') };
}

test('reuses an existing pack, selects the requested episode and accepts a 307 without fetching video', async () => {
  const {calls,play} = fixture();
  assert.equal(await play(), cdn);
  assert.deepEqual(calls.map(c => c.path), ['mylist','myitem','requestdl']);
  const {url,opts} = calls.at(-1);
  assert.equal(url.searchParams.get('torrent_id'), '20');
  assert.equal(url.searchParams.get('file_id'), '7');
  assert.equal(url.searchParams.get('redirect'), 'true');
  assert.equal(url.searchParams.has('zip_link'), false);
  assert.equal(url.searchParams.get('user_ip'), '192.0.2.1');
  assert.equal(opts.headers.Authorization, undefined);
  assert.equal(opts.redirect, 'manual');
});

test('overlapping player probes share one new transfer and handle a JSON link', async () => {
  const {calls,play} = fixture({prior:false,redirect:false});
  assert.deepEqual(await Promise.all([play(),play()]), [cdn,cdn]);
  assert.equal(calls.filter(c => c.path === 'createtorrent').length, 1);
});

test('does not guess between equal-sized files or use another transfer', async () => {
  await assert.rejects(fixture({item:{hash:'c'.repeat(40)}}).play(), /tb_identity/);
  await assert.rejects(fixture({item:{files:files.map(f=>({...f,name:'other.mkv'}))}}).play(), /tb_file_unmatched/);
  await assert.rejects(fixture({item:{files:null,download_state:'downloading'}}).play(), /tb_pending/);
});

test('rejects nested credentials, API permalinks and unsafe transports', async () => {
  for (const link of ['https://cdn.example/video?x=example%252Dsecret','https://api.torbox.app/link','http://cdn.example/movie','https://user:pass@cdn.example/movie']) {
    await assert.rejects(fixture({link,redirect:false}).play(), /tb_(private|bad)_link/);
  }
});
